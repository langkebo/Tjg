/**
 * useMsgInputFileUpload — file upload sub-composable extracted from useMsgInputSend.
 *
 * Handles:
 *  - processGenericFile: uploading a File object (with encryption awareness)
 *  - processGenericPathFile: uploading a file referenced by local path
 *  - sendFilesDirect: batch file sending with concurrency control
 */

import pLimit from 'p-limit'
import type { Ref } from 'vue'
import { nextTick } from 'vue'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { useMitt } from '@/composables/common/useMitt'
import { MessageStatusEnum, MittEnum, MsgEnum } from '@/enums'
import { useI18nGlobal } from '@/services/i18n'
import { matrixMediaService } from '@/services/matrix/media/MatrixMediaService'
import { isPayloadTooLarge } from '@/services/matrix/media/mediaUploadHelpers'
import { isUploadAbortedError } from '@/services/media/uploadAbort'
import type { ServerUploadProgress } from '@/services/performance/ChunkUploadService'
import { getStrategy } from '@/strategy/MessageStrategy.ts'
import { isPathUploadFile, type UploadFile } from '@/utils/FileType'
import { createLogger } from '@/utils/Logger'
import { globalFileUploadQueue } from '../common/useFileUploadQueue'
import {
  type FileUploadContext,
  type FileUploadHooks,
  processGenericFile,
  processGenericPathFile
} from './fileUploadProcessors'
import { clearFileUploadTask, registerFileUploadTask, setFileUploadController } from './fileUploadTaskRegistry'

const logger = createLogger('MsgInputFileUpload')

interface FileUploadJob {
  file: UploadFile
  fileId: string | undefined
  tempMsgId: string
}

export function useMsgInputFileUpload(
  messageInputDom: Ref<HTMLElement>,
  ctx: FileUploadContext,
  send: () => Promise<void>
) {
  const { globalStore, reply, userUid, chatStore } = ctx
  const { t } = useI18nGlobal()
  const { showFeedback } = useActionFeedback()

  const sendFilesDirect = async (files: UploadFile[]) => {
    const targetRoomId = globalStore.currentSessionRoomId

    // 上传前配额预检：接口不可用时 checkQuota 返回 null，直接放行，不阻断上传主链。
    const quota = await matrixMediaService.checkQuota()
    if (quota && quota.limit > 0) {
      const totalSize = files.reduce((sum, file) => sum + file.size, 0)
      if (quota.remaining !== null && quota.remaining < totalSize) {
        showFeedback(t('setting.storage.quota_exceeded_upload'), 'warning')
        return
      }
    }

    globalFileUploadQueue.initQueue(files)

    const baseTempId = Date.now()
    const jobs: FileUploadJob[] = files.map((file, index) => {
      const fileId = globalFileUploadQueue.queue.items[index]?.id
      const tempMsgId = String(baseTempId * 1000 + index)
      return { file, fileId, tempMsgId }
    })

    const fileStrategy = await getStrategy(MsgEnum.FILE)
    const replyPayload = reply.value.content
      ? {
          body: reply.value.content,
          id: reply.value.key,
          username: reply.value.accountName,
          type: MsgEnum.FILE
        }
      : undefined

    for (const job of jobs) {
      const tempMsg = await Promise.resolve(
        fileStrategy.buildMessageType(
          job.tempMsgId,
          {
            url: '',
            fileName: job.file.name,
            size: job.file.size,
            mimeType: job.file.type,
            replyMsgId: reply.value.content ? reply.value.key : undefined,
            reply: replyPayload
          },
          globalStore,
          userUid
        )
      )
      tempMsg.message.roomId = targetRoomId
      tempMsg.message.status = MessageStatusEnum.SENDING
      tempMsg.uploadProgress = 0
      void chatStore.pushMsg(tempMsg)
    }
    useMitt.emit(MittEnum.CHAT_SCROLL_BOTTOM)

    await nextTick()
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    })

    const runJob = async (job: FileUploadJob) => {
      const { tempMsgId, fileId } = job
      const controller = new AbortController()
      setFileUploadController(tempMsgId, controller)
      try {
        if (fileId) {
          globalFileUploadQueue.updateFileStatus(fileId, 'uploading', 0)
        }

        const messageStrategy = await getStrategy(MsgEnum.FILE)
        const hooks: FileUploadHooks = {
          signal: controller.signal,
          ...(fileId
            ? {
                onProgress: (percentage: number) => {
                  globalFileUploadQueue.updateFileProgress(fileId, percentage)
                },
                onServerProgress: (progress: ServerUploadProgress) => {
                  const { uploadedChunks, totalChunks, uploadedSize, totalSize, status } = progress
                  globalFileUploadQueue.updateFileServerProgress(fileId, uploadedChunks, totalChunks, {
                    uploadedSize,
                    totalSize,
                    status
                  })
                }
              }
            : {})
        }

        if (isPathUploadFile(job.file)) {
          await processGenericPathFile(job.file, tempMsgId, messageStrategy, targetRoomId, ctx, hooks)
        } else {
          await processGenericFile(job.file, tempMsgId, messageStrategy, targetRoomId, ctx, hooks)
        }

        if (fileId) {
          globalFileUploadQueue.updateFileStatus(fileId, 'completed', 100)
        }
        clearFileUploadTask(tempMsgId)
      } catch (error) {
        logger.error(`${job.file.name} 发送失败:`, error)

        if (fileId) {
          globalFileUploadQueue.updateFileStatus(fileId, 'failed', 0)
        }

        chatStore.updateMsg({ msgId: tempMsgId, status: MessageStatusEnum.FAILED })
        if (controller.signal.aborted || isUploadAbortedError(error)) {
          showFeedback(t('hooks.msg_input.file_upload_cancelled'), 'info')
        } else {
          // 413 已走过「单次上传 → 分片上传」回退，仍失败说明确实超过服务端上限，
          // 不能再提示笼统的「发送失败」（用户会反复重试同一个大文件）。
          const feedbackMessage = isPayloadTooLarge(error)
            ? t('hooks.msg_input.file_too_large', { fileName: job.file.name })
            : t('hooks.msg_input.file_send_failed', { fileName: job.file.name })
          showFeedback(feedbackMessage, 'error')
        }
      } finally {
        setFileUploadController(tempMsgId, undefined)
      }
    }

    const limit = pLimit(3)
    const tasks = jobs.map((job) => {
      registerFileUploadTask(job.tempMsgId, () => runJob(job))
      return limit(() => runJob(job))
    })

    await Promise.allSettled(tasks)

    try {
      await nextTick()
      if (
        messageInputDom.value?.querySelectorAll('img').length > 0 &&
        globalStore.currentSessionRoomId === targetRoomId
      ) {
        const contentType = ctx.getMessageContentType(messageInputDom)
        if (contentType === MsgEnum.IMAGE || contentType === MsgEnum.EMOJI) {
          await send()
        }
      }
    } catch (error) {
      logger.error('自动发送输入框图片失败:', error)
    }
  }

  return { sendFilesDirect, processGenericFile, processGenericPathFile }
}
