import { toAppError } from '@/common/errors'
import { playMessageSendSound } from '@/composables/common/useMessageSound'
import { useMitt } from '@/composables/common/useMitt'
import { MessageStatusEnum, MittEnum } from '@/enums'
import { matrixClientService } from '@/services/matrix/MatrixClientService'
import type { ConnectionState } from '@/services/matrix/MatrixConnectionManager'
import type { SendMessagePayload } from '@/services/matrix/messaging/MatrixMessageService'
import { matrixMessageService } from '@/services/matrix/messaging/MatrixMessageService'
import { isRetryableNetworkError } from '@/services/matrix/network/runtimeFetchErrors'
import { offlineQueueService } from '@/services/offline/OfflineQueueService'
import { useChatStore } from '@/stores/domains/chat/chat'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('MessageSender')

/**
 * 可以立即发送的传输状态。
 *
 * `CATCHUP` 只是历史消息补齐阶段（SDK 已在正常 sync），发送请求完全可用；
 * 把它排除会让「在线但仍在追历史」时发出的消息被静默塞进离线队列。
 */
const SENDABLE_STATES: ReadonlySet<ConnectionState> = new Set<ConnectionState>(['CONNECTED', 'CATCHUP'])

type SendWithTrackingOptions = {
  tempMsgId: string
  payload: SendMessagePayload
  /** 是否在发送成功后更新会话最近活跃时间，默认 true */
  updateSessionActive?: boolean
  /** 是否在状态变更时滚动至底部，默认 true */
  scrollOnUpdate?: boolean
  onSuccess?: (payload: { oldMsgId: string; message: { id: string; body: unknown }; timeBlock: number }) => void
  onError?: (msgId?: string) => void
}

export const useMessageSender = () => {
  const chatStore = useChatStore()

  const sendWithTracking = async (options: SendWithTrackingOptions) => {
    const { tempMsgId, payload, updateSessionActive = true, scrollOnUpdate = true, onSuccess, onError } = options

    const matrixState = matrixClientService.getConnectionState()
    const canSend = navigator.onLine && SENDABLE_STATES.has(matrixState)

    if (!canSend) {
      // 阅后即焚必须在线发送：离线入队无法完成服务端 TTL 登记，会变成「永不焚毁」。
      if (payload.burnAfterRead) {
        chatStore.updateMsg({ msgId: tempMsgId, status: MessageStatusEnum.FAILED })
        onError?.(tempMsgId)
        return
      }
      offlineQueueService.enqueue('message', payload.roomId, {
        tempMsgId,
        payload,
        updateSessionActive,
        scrollOnUpdate
      })
      chatStore.updateMsg({ msgId: tempMsgId, status: MessageStatusEnum.SENDING })
      return
    }

    try {
      const response = await matrixMessageService.sendStructuredMessage(payload)
      const result = {
        oldMsgId: tempMsgId,
        message: {
          id: response.event_id,
          body: payload.body
        },
        timeBlock: Date.now()
      }

      chatStore.updateMsg({
        msgId: tempMsgId,
        status: MessageStatusEnum.SUCCESS,
        newMsgId: response.event_id,
        body: payload.body as Record<string, unknown>,
        timeBlock: result.timeBlock
      })
      if (scrollOnUpdate) {
        useMitt.emit(MittEnum.CHAT_SCROLL_BOTTOM)
      }
      void playMessageSendSound()
      onSuccess?.(result)
    } catch (err) {
      logger.error('发送消息失败', err)
      // 传输层失败（如连接被重置但 navigator.onLine 仍为 true）按离线策略入队，
      // 等连接恢复后由离线队列自动补发；服务端业务拒绝（如 M_FORBIDDEN）不重试。
      const appError = toAppError(err)
      const isTransportFailure = (appError.category === 'network' && appError.retryable) || isRetryableNetworkError(err)
      if (isTransportFailure && !payload.burnAfterRead) {
        offlineQueueService.enqueue('message', payload.roomId, {
          tempMsgId,
          payload,
          updateSessionActive,
          scrollOnUpdate
        })
        chatStore.updateMsg({ msgId: tempMsgId, status: MessageStatusEnum.SENDING })
        // 连接状态可能仍停留在 CONNECTED（不会产生状态迁移事件），主动触发一次重放；
        // 传输仍不可达时队列会保持 pending 并延迟重试，不消耗业务重试次数。
        void offlineQueueService.replayAll()
      } else {
        chatStore.updateMsg({
          msgId: tempMsgId,
          status: MessageStatusEnum.FAILED
        })
        if (scrollOnUpdate) {
          useMitt.emit(MittEnum.CHAT_SCROLL_BOTTOM)
        }
        onError?.(tempMsgId)
      }
    }

    if (updateSessionActive) {
      chatStore.updateSessionLastActiveTime(payload.roomId)
    }
  }

  return {
    sendWithTracking
  }
}
