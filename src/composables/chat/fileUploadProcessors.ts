import { readFile } from '@tauri-apps/plugin-fs'
import type { Ref } from 'vue'
import { MessageStatusEnum, MsgEnum } from '@/enums'
import { useI18nGlobal } from '@/services/i18n'
import { cryptoSDKAdapter } from '@/services/matrix/crypto/CryptoSDKAdapter'
import { matrixMediaService } from '@/services/matrix/media/MatrixMediaService'
import type { SendMessagePayload } from '@/services/matrix/messaging/MatrixMessageService'
import { createUploadAbortedError, isUploadAbortedError } from '@/services/media/uploadAbort'
import type { ServerUploadProgress } from '@/services/performance/ChunkUploadService'
import type { MessageStrategy } from '@/strategy/MessageStrategy'
import type { PathUploadFile } from '@/utils/FileType'
import { createLogger } from '@/utils/Logger'
import { UploadProviderEnum } from '../common/useUpload'
import { buildVideoUploadInfo, isImageUpload, isVideoUpload, withImageInfo, withVideoInfo } from './imageUploadBody'
import {
  type ChatStoreLike,
  createRafProgressUpdater,
  type GlobalStoreLike,
  type ReplyState,
  type StrategyReplyArg
} from './msgInputTypes'

const logger = createLogger('MsgInputFileUpload')

/** 上传大小上限（500MB），blob 与路径两条链路统一使用 */
export const MAX_UPLOAD_SIZE = 500 * 1024 * 1024

export interface FileUploadContext {
  reply: Ref<ReplyState>
  userUid: Ref<string>
  globalStore: GlobalStoreLike
  chatStore: ChatStoreLike
  sendWithTracking: (options: { tempMsgId: string; payload: SendMessagePayload }) => Promise<unknown>
  getMessageContentType: (messageInputDom: Ref<HTMLElement>) => MsgEnum
}

export interface FileUploadHooks {
  onProgress?: (percentage: number) => void
  onServerProgress?: (progress: ServerUploadProgress) => void
  signal?: AbortSignal
}

/** 上传 File 对象（含加密判定与 path 上传失败回退 blob）。 */
export async function processGenericFile(
  file: File,
  tempMsgId: string,
  messageStrategy: MessageStrategy,
  targetRoomId: string,
  ctx: FileUploadContext,
  hooks?: FileUploadHooks
): Promise<void> {
  const { reply, globalStore, userUid, chatStore, sendWithTracking } = ctx
  const { t } = useI18nGlobal()
  if (file.size <= 0) {
    throw new Error(t('hooks.msg_input.file_send_failed', { fileName: file.name }))
  }
  if (file.size > MAX_UPLOAD_SIZE) {
    throw new Error(t('hooks.msg_input.file_size_exceeded'))
  }
  // 上传链统一走 FILE 策略（500MB 上限、blob/path 双通道）；图片/视频只改发送时的 msgtype 与 info 字段。
  const msgType = isImageUpload(file) ? MsgEnum.IMAGE : isVideoUpload(file) ? MsgEnum.VIDEO : MsgEnum.FILE
  const msg = await messageStrategy.getMsg('', reply.value as StrategyReplyArg, [file])
  const messageBody = messageStrategy.buildMessageBody(msg, reply.value as StrategyReplyArg)
  const videoInfo = msgType === MsgEnum.VIDEO ? await buildVideoUploadInfo(file) : null

  const tempMsg = await Promise.resolve(
    messageStrategy.buildMessageType(tempMsgId, { ...messageBody, url: '' }, globalStore, userUid)
  )
  tempMsg.message.roomId = targetRoomId
  tempMsg.message.status = MessageStatusEnum.SENDING
  chatStore.pushMsg(tempMsg)

  let isProgressActive = true
  const cleanup = () => {
    isProgressActive = false
  }

  try {
    const updateProgress = createRafProgressUpdater(chatStore, tempMsgId)
    const progressCallback = (pct: number) => {
      if (!isProgressActive || hooks?.signal?.aborted) return
      updateProgress(pct)
      hooks?.onProgress?.(pct)
    }

    const isEncrypted = await cryptoSDKAdapter.requireRoomEncryptionState(targetRoomId)
    if (hooks?.signal?.aborted) throw createUploadAbortedError()

    // 两条上传链：
    //  - path 版（strategy.uploadFile/doUpload）：只在「path 指向真实本地文件」时可用（Tauri）；
    //  - blob 版（matrixMediaService.uploadFile）：浏览器 / Web / van-uploader 选出的 File。
    //
    // 历史缺陷：无路径时也走 path 版，把 `undefined` 透给 Tauri fs，抛的是
    // `TypeError: Cannot read properties of undefined (reading 'isFile')`，
    // 用户只看到「文件上传失败，请重试」，附件选完永远发不出去。
    // 现在不仅按「有没有 path」分流，**path 版失败也会回退 blob** —— 因为沙箱/WebView
    // 里 `hasTauriRuntime()` 可能为真，但 fs 实际不可用（e2e 的 Tauri shim 就是如此）。
    const localPath = typeof msg.path === 'string' ? msg.path : ''

    const uploadFromBlob = async (): Promise<void> => {
      const result = await matrixMediaService.uploadFile(file, progressCallback, hooks?.onServerProgress, hooks?.signal)
      messageBody.url = result.contentUri
    }

    if (isEncrypted) {
      const result = await matrixMediaService.uploadEncryptedFile(
        file,
        progressCallback,
        hooks?.onServerProgress,
        hooks?.signal
      )
      messageBody.encryptedFile = result.encryptedFile
      // 本地消息体同时保留密文 mxc 地址：图片/文件气泡据此下载解密并立即渲染，
      // 构建 Matrix 事件内容时仍只写入 content.file，不会泄露成明文 url。
      messageBody.url = result.contentUri
      if (videoInfo?.thumbnail) {
        try {
          const thumbnailUpload = await matrixMediaService.uploadEncryptedFile(videoInfo.thumbnail)
          messageBody.thumbnailEncryptedFile = thumbnailUpload.encryptedFile
        } catch (error) {
          logger.warn('视频缩略图加密上传失败，按无缩略图发送:', error)
        }
      }
    } else if (!localPath) {
      await uploadFromBlob()
    } else {
      try {
        const { uploadUrl, downloadUrl, config } = await messageStrategy.uploadFile(localPath, {
          provider: UploadProviderEnum.DEFAULT
        })
        const uploadedUrl = await messageStrategy.doUpload(localPath, uploadUrl, {
          ...config,
          progressCallback,
          serverProgressCallback: hooks?.onServerProgress,
          signal: hooks?.signal
        } as Record<string, unknown>)
        messageBody.url = uploadedUrl || downloadUrl
      } catch (error) {
        if (hooks?.signal?.aborted || isUploadAbortedError(error)) throw createUploadAbortedError()
        logger.warn('path 版上传不可用，回退 blob 直传:', error)
        await uploadFromBlob()
      }
    }
    cleanup()

    let thumbUrl = ''
    if (videoInfo?.thumbnail && !isEncrypted) {
      try {
        const thumbnailResult = await matrixMediaService.uploadFile(videoInfo.thumbnail)
        thumbUrl = thumbnailResult.contentUri
      } catch (error) {
        logger.warn('视频缩略图上传失败，按无缩略图发送:', error)
      }
    }

    delete (messageBody as Record<string, unknown>).path

    const finalBody =
      msgType === MsgEnum.IMAGE
        ? await withImageInfo(messageBody, file)
        : msgType === MsgEnum.VIDEO && videoInfo
          ? withVideoInfo(messageBody, videoInfo, thumbUrl)
          : messageBody

    chatStore.updateMsg({
      msgId: tempMsgId,
      body: finalBody,
      type: msgType,
      status: MessageStatusEnum.SENDING
    })

    await sendWithTracking({
      tempMsgId,
      payload: { id: tempMsgId, roomId: targetRoomId, msgType, body: finalBody }
    })
  } catch (error) {
    cleanup()
    throw error
  }
}

/** 上传带本地路径的文件（Tauri 选中的路径或拖拽文件）。 */
export async function processGenericPathFile(
  file: PathUploadFile,
  tempMsgId: string,
  messageStrategy: MessageStrategy,
  targetRoomId: string,
  ctx: FileUploadContext,
  hooks?: FileUploadHooks
): Promise<void> {
  const { reply, globalStore, userUid, chatStore, sendWithTracking } = ctx
  const { t } = useI18nGlobal()
  if (file.size <= 0) {
    throw new Error(t('hooks.msg_input.file_send_failed', { fileName: file.name }))
  }
  if (file.size > MAX_UPLOAD_SIZE) {
    throw new Error(t('hooks.msg_input.file_size_exceeded'))
  }

  const msgType = isImageUpload(file) ? MsgEnum.IMAGE : isVideoUpload(file) ? MsgEnum.VIDEO : MsgEnum.FILE
  const msg = {
    type: msgType,
    path: file.path,
    fileName: file.name,
    size: file.size,
    mimeType: file.type,
    reply: reply.value.content ? { content: reply.value.content, key: reply.value.key } : undefined
  }

  const messageBody = messageStrategy.buildMessageBody(msg, reply.value as StrategyReplyArg)
  const videoInfo = msgType === MsgEnum.VIDEO ? await buildVideoUploadInfo(file) : null

  const tempMsg = await Promise.resolve(
    messageStrategy.buildMessageType(tempMsgId, { ...messageBody, url: '' }, globalStore, userUid)
  )
  tempMsg.message.roomId = targetRoomId
  tempMsg.message.status = MessageStatusEnum.SENDING
  chatStore.pushMsg(tempMsg)

  let isProgressActive = true
  const cleanup = () => {
    isProgressActive = false
  }

  try {
    const updateProgress = createRafProgressUpdater(chatStore, tempMsgId)
    const progressCallback = (pct: number) => {
      if (!isProgressActive || hooks?.signal?.aborted) return
      updateProgress(pct)
      hooks?.onProgress?.(pct)
    }

    const isEncrypted = await cryptoSDKAdapter.requireRoomEncryptionState(targetRoomId)
    if (hooks?.signal?.aborted) throw createUploadAbortedError()

    let thumbUrl = ''
    if (isEncrypted) {
      // file.path 可能是两种来源，均可通过收窄后的 fs:read-files scope：
      //  1. dialog open() 选中的原始路径 —— Tauri v2 会自动把选中文件加入 fs scope；
      //  2. 拖拽路径 —— 已由 FileUtil.copyDroppedFilesToAppScope 复制到 $APPDATA/userData/dropped。
      const fileData = await readFile(file.path)
      const fileBlob = new File([fileData], file.name, { type: file.type })
      const result = await matrixMediaService.uploadEncryptedFile(
        fileBlob,
        progressCallback,
        hooks?.onServerProgress,
        hooks?.signal
      )
      cleanup()
      messageBody.encryptedFile = result.encryptedFile
      messageBody.url = result.contentUri
      if (videoInfo?.thumbnail) {
        try {
          const thumbnailUpload = await matrixMediaService.uploadEncryptedFile(videoInfo.thumbnail)
          messageBody.thumbnailEncryptedFile = thumbnailUpload.encryptedFile
        } catch (error) {
          logger.warn('视频缩略图加密上传失败，按无缩略图发送:', error)
        }
      }
    } else {
      const { uploadUrl, downloadUrl, config } = await messageStrategy.uploadFile(msg.path, {
        provider: UploadProviderEnum.DEFAULT
      })
      const uploadedUrl = await messageStrategy.doUpload(msg.path, uploadUrl, {
        ...config,
        progressCallback,
        serverProgressCallback: hooks?.onServerProgress,
        signal: hooks?.signal
      } as Record<string, unknown>)
      cleanup()
      messageBody.url = uploadedUrl || downloadUrl
      if (videoInfo?.thumbnail) {
        try {
          const thumbnailResult = await matrixMediaService.uploadFile(videoInfo.thumbnail)
          thumbUrl = thumbnailResult.contentUri
        } catch (error) {
          logger.warn('视频缩略图上传失败，按无缩略图发送:', error)
        }
      }
    }

    delete (messageBody as Record<string, unknown>).path

    const finalBody =
      msgType === MsgEnum.IMAGE
        ? await withImageInfo(messageBody, file)
        : msgType === MsgEnum.VIDEO && videoInfo
          ? withVideoInfo(messageBody, videoInfo, thumbUrl)
          : messageBody

    chatStore.updateMsg({
      msgId: tempMsgId,
      body: finalBody,
      type: msgType,
      status: MessageStatusEnum.SENDING
    })

    await sendWithTracking({
      tempMsgId,
      payload: { id: tempMsgId, roomId: targetRoomId, msgType, body: finalBody }
    })
  } catch (error) {
    cleanup()
    throw error
  }
}
