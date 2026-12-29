import { computed, reactive, ref } from 'vue'
import type { MessageLoadFailure } from './messageLoadFailure'
import type { MessageType } from './types'

export interface MessageListOptions {
  isLast: boolean
  isLoading: boolean
  cursor: string
  hasLoadedOnce?: boolean
  loadFailed?: MessageLoadFailure | null
  /** 实时帧处理失败标记：与 loadFailed 分开，避免把「单帧失败」误写成「首屏/翻页失败」 */
  liveFailed?: MessageLoadFailure | null
}

interface MessageScopedStateOptions {
  /** 读取当前会话房间 ID */
  getCurrentRoomId: () => string
  messageOptions: Record<string, MessageListOptions>
  replyMapping: Record<string, Record<string, string[]>>
}

/** 当前会话作用域的响应式状态（消息分页选项、回复映射、新消息角标、引用源消息）。 */
export function createMessageScopedState(options: MessageScopedStateOptions) {
  const { getCurrentRoomId, messageOptions, replyMapping } = options

  // getter 必须纯：读取时写入会把房间“播种”成 hasLoadedOnce:false 永不翻转（骨架屏卡死）；缺失房间给稳定默认对象即可
  const currentMessageOptions = computed({
    get: () => {
      const roomId = getCurrentRoomId()
      return (
        messageOptions[roomId] ??
        ({ isLast: false, isLoading: false, cursor: '', hasLoadedOnce: false } as MessageListOptions)
      )
    },
    set: (val) => {
      const roomId = getCurrentRoomId()
      messageOptions[roomId] = val as MessageListOptions
    }
  })

  const currentReplyMap = computed({
    get: () => {
      const roomId = getCurrentRoomId()
      const current = replyMapping[roomId]
      if (current === undefined) {
        replyMapping[roomId] = {}
      }
      return replyMapping[roomId]
    },
    set: (val) => {
      const roomId = getCurrentRoomId()
      replyMapping[roomId] = val as Record<string, string[]>
    }
  })

  const newMsgCount = reactive<Record<string, { count: number; isStart: boolean }>>({})

  const currentNewMsgCount = computed({
    get: () => {
      const roomId = getCurrentRoomId()
      const current = newMsgCount[roomId]
      if (current === undefined) {
        newMsgCount[roomId] = { count: 0, isStart: false }
      }
      return newMsgCount[roomId]
    },
    set: (val) => {
      const roomId = getCurrentRoomId()
      newMsgCount[roomId] = val as { count: number; isStart: boolean }
    }
  })

  const currentMsgReply = ref<Partial<MessageType>>({})

  return { currentMessageOptions, currentReplyMap, newMsgCount, currentNewMsgCount, currentMsgReply }
}
