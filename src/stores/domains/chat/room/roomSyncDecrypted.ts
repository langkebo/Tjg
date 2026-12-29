import { type ShallowRef, triggerRef } from 'vue'
import { MessageStatusEnum } from '@/enums'
import { matrixClientService } from '@/services/matrix/MatrixClientService'
import { matrixEventService } from '@/services/matrix/MatrixEventService'
import { matrixRoomCreationService } from '@/services/matrix/room/CreationService'
import type { RoomInfo } from '@/services/types'
import { useChatStore } from '@/stores/domains/chat/chat'
import { getBurnEntry } from '@/utils/burnLedger'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('RoomStore.Sync')

/** 统一消息正文形状：对象原样返回，字符串包装成 content/body。 */
export function normalizeMessageBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object') {
    return body as Record<string, unknown>
  }
  return {
    body: String(body ?? ''),
    content: String(body ?? '')
  }
}

function hasRenderableMessageBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') {
    return typeof body === 'string' && body.length > 0
  }
  const typedBody = body as { content?: unknown; body?: unknown }
  return typeof typedBody.content === 'string' || typeof typedBody.body === 'string'
}

/** 处理 `eventDecrypted`：解密回填、失败标记、撤回态补齐与失败局部标记。 */
export function createDecryptedEventHandler(rooms: ShallowRef<Map<string, RoomInfo>>) {
  return (payload: unknown) => {
    const chatStore = useChatStore()
    const { event, err, room } = payload as {
      event?: Parameters<typeof matrixEventService.convertEventToMessage>[0]
      err?: Error
      room?: Parameters<typeof matrixEventService.convertEventToMessage>[1]
    }
    if (!event || !room) {
      return
    }

    try {
      const message = matrixEventService.convertEventToMessage(event, room)
      if (!message?.message?.id) {
        return
      }

      // 解密失败也走同一条落地路径：Event.decrypted 带 err 触发时，SDK 已把事件
      // 置为 m.bad.encrypted（或仅置 decryptionFailureReason）。此前这里对 err 直接
      // return，导致 m.room.encrypted 阶段插入的空正文占位永远停留在空白气泡。
      const decryptionFailed =
        Boolean(err) ||
        message.message.isBadEncrypted === true ||
        (typeof event.isDecryptionFailure === 'function' && event.isDecryptionFailure() === true)
      if (decryptionFailed) {
        message.message.isBadEncrypted = true
        const failedBody = normalizeMessageBody(message.message.body)
        if (failedBody.content !== '[无法解密的消息]') {
          message.message.body = { ...failedBody, content: '[无法解密的消息]' }
        }
      }

      const roomId = message.message.roomId

      // 撤回先于解密到达时，SDK 已清空 content；这里不要用空正文覆盖撤回文案，
      // 只补齐撤回态，避免加密房里撤回后只剩一个空气泡。
      if (event.isRedacted()) {
        const existingMessage =
          chatStore.getMessage?.(message.message.id) ?? chatStore.messageMap?.[roomId]?.[message.message.id]
        const selfId = matrixClientService.getClient()?.getUserId?.()
        const burnEntry = selfId ? getBurnEntry(selfId, message.message.id) : undefined
        if (existingMessage?.message.burnAfterRead === true || burnEntry) {
          // 阅后即焚到期由服务端 redaction 驱动，语义是焚毁而非普通撤回：
          // 保留原消息类型并切到焚毁遮罩，避免覆盖成「撤回了一条消息」占位。
          if (existingMessage) {
            chatStore.updateMsg?.({
              msgId: message.message.id,
              roomId,
              isBurning: false,
              isBurned: true,
              burnRemainingSeconds: 0
            })
          }
        } else {
          void chatStore.updateRecallMsg({ msgId: message.message.id, roomId, recallUid: event.getSender() ?? '' })
        }
        rooms.value.set(roomId, matrixRoomCreationService.convertRoomToRoomInfo(room))
        triggerRef(rooms)
        chatStore.clearLiveFailure(roomId)
        return
      }

      const body = normalizeMessageBody(message.message.body)

      if (chatStore.checkMsgExist(roomId, message.message.id)) {
        // 解密前占位消息正文为空（或解密失败标记），据此判断本次回填是否需要补发通知；
        // 已有可渲染正文的重复解密事件不重复打扰。
        const existingBeforeUpdate = chatStore.messageMap?.[roomId]?.[message.message.id]
        const wasPlaceholder =
          Boolean(existingBeforeUpdate) &&
          (existingBeforeUpdate?.message.isBadEncrypted === true ||
            !hasRenderableMessageBody(existingBeforeUpdate?.message.body))
        // 解密结果：以同一事件 ID 原地替换正文，同时同步类型与失败标记，
        // 避免重建消息破坏排序与已读回执。
        chatStore.updateMsg({
          msgId: message.message.id,
          roomId,
          status: MessageStatusEnum.SUCCESS,
          body,
          type: message.message.type,
          isBadEncrypted: decryptionFailed,
          burnAfterRead: message.message.burnAfterRead,
          burnRemainingSeconds: message.message.burnRemainingSeconds
        })
        // 解密失败不是新消息到达，不补发通知；只有成功回填的占位才通知。
        if (wasPlaceholder && !decryptionFailed) {
          chatStore.notifyMessage?.(message.message.id, roomId)
        }
      } else {
        chatStore.pushMsg(message)
      }

      rooms.value.set(roomId, matrixRoomCreationService.convertRoomToRoomInfo(room))
      triggerRef(rooms)
      chatStore.clearLiveFailure(roomId)
    } catch (error) {
      // 解密后补发同样属于「单帧处理」：不能冒泡到 SDK 事件总线，
      // 也不能静默丢帧；失败按房间记到 liveFailed，交给局部失败横幅重试。
      logger.error(`[RoomStore] 解密后推送消息失败 roomId=${room.roomId}:`, error)
      chatStore.markLiveFailure(room.roomId, error)
    }
  }
}
