import { MessageStatusEnum } from '@/enums'
import type { MessageType } from './types'

/**
 * 维护每个房间消息按 `message.id` 升序的有序键集合。
 *
 * 历史实现额外维护 `key -> index` 反向映射，并在每次消息变更时整体重建该映射。
 * 它只服务于「跳转到指定消息」这类低频动作，却让每条消息都要付出 O(n) 遍历，
 * 还会在 reactive 容器上重新创建 n 个代理键。现改为按需线性查找（见 `getMsgIndex`），
 * 只在用户真正触发跳转时扫描一次。
 */
export const createMessageSortedKeys = (
  messageMap: Record<string, Record<string, MessageType>>,
  sortedMessageKeys: Record<string, string[]>
) => {
  const ensureSortedMessageState = (roomId: string) => {
    if (!sortedMessageKeys[roomId]) {
      sortedMessageKeys[roomId] = []
    }
  }

  const setSortedMessageKeys = (roomId: string, keys: string[]) => {
    sortedMessageKeys[roomId] = keys
  }

  const getMessageOrder = (msg?: MessageType) => {
    if (!msg) {
      return 0
    }

    const sendTime = Number(msg.message.sendTime ?? msg.sendTime ?? 0)
    if (Number.isFinite(sendTime) && sendTime > 0) {
      return sendTime
    }

    const idOrder = Number(msg.message.id ?? 0)
    return Number.isFinite(idOrder) ? idOrder : 0
  }

  /**
   * 排序口径（跨端统一，桌面/移动端共用本集合）：
   * 1. 本地未确认消息（pending/sending/failed）恒排在已确认消息之后，按本地发送时间升序；
   * 2. 已确认消息按服务端 `origin_server_ts`（写入 sendTime）升序，跨端一致，不依赖本机时钟；
   * 3. 时间相同以消息键字典序稳定兜底；纯数字旧消息键沿用数字序。
   */
  const isPendingMessage = (msg?: MessageType) => {
    const status = msg?.message?.status
    return (
      status === MessageStatusEnum.PENDING ||
      status === MessageStatusEnum.SENDING ||
      status === MessageStatusEnum.FAILED
    )
  }

  const compareMessageKeys = (roomId: string, leftKey: string, rightKey: string) => {
    const roomMessages = messageMap[roomId]
    const leftMsg = roomMessages?.[leftKey]
    const rightMsg = roomMessages?.[rightKey]
    const leftPending = isPendingMessage(leftMsg)
    const rightPending = isPendingMessage(rightMsg)

    if (leftPending !== rightPending) {
      return leftPending ? 1 : -1
    }
    if (leftPending && rightPending) {
      const pendingDiff = getMessageOrder(leftMsg) - getMessageOrder(rightMsg)
      return pendingDiff !== 0 ? pendingDiff : leftKey.localeCompare(rightKey)
    }

    const leftNumeric = Number(leftKey)
    const rightNumeric = Number(rightKey)
    const bothNumeric = Number.isFinite(leftNumeric) && Number.isFinite(rightNumeric)
    if (bothNumeric) {
      return leftNumeric - rightNumeric
    }

    const orderDiff = getMessageOrder(leftMsg) - getMessageOrder(rightMsg)
    if (orderDiff !== 0) {
      return orderDiff
    }

    return leftKey.localeCompare(rightKey)
  }

  const findMessageInsertIndex = (roomId: string, messageKey: string) => {
    ensureSortedMessageState(roomId)
    const keys = sortedMessageKeys[roomId]
    let low = 0
    let high = keys.length

    while (low < high) {
      const mid = (low + high) >> 1
      if (compareMessageKeys(roomId, keys[mid], messageKey) <= 0) {
        low = mid + 1
      } else {
        high = mid
      }
    }

    return low
  }

  const mergeSortedMessageKeys = (roomId: string, incomingKeys: string[]) => {
    ensureSortedMessageState(roomId)
    if (!incomingKeys.length) {
      return
    }

    const existingKeys = sortedMessageKeys[roomId]
    const existingKeySet = new Set(existingKeys)
    const uniqueIncomingKeys = incomingKeys.filter((key) => !existingKeySet.has(key))
    if (!uniqueIncomingKeys.length) {
      return
    }

    uniqueIncomingKeys.sort((a, b) => compareMessageKeys(roomId, a, b))

    const mergedKeys: string[] = []
    let existingIndex = 0
    let incomingIndex = 0

    while (existingIndex < existingKeys.length && incomingIndex < uniqueIncomingKeys.length) {
      if (compareMessageKeys(roomId, existingKeys[existingIndex], uniqueIncomingKeys[incomingIndex]) <= 0) {
        mergedKeys.push(existingKeys[existingIndex])
        existingIndex++
      } else {
        mergedKeys.push(uniqueIncomingKeys[incomingIndex])
        incomingIndex++
      }
    }

    if (existingIndex < existingKeys.length) {
      mergedKeys.push(...existingKeys.slice(existingIndex))
    }
    if (incomingIndex < uniqueIncomingKeys.length) {
      mergedKeys.push(...uniqueIncomingKeys.slice(incomingIndex))
    }

    setSortedMessageKeys(roomId, mergedKeys)
  }

  const getCurrentSortedMessageKeys = (roomId: string) => {
    ensureSortedMessageState(roomId)
    if (sortedMessageKeys[roomId].length === 0 && messageMap[roomId]) {
      setSortedMessageKeys(
        roomId,
        Object.keys(messageMap[roomId]).sort((a, b) => compareMessageKeys(roomId, a, b))
      )
    }
    return sortedMessageKeys[roomId]
  }

  return {
    ensureSortedMessageState,
    setSortedMessageKeys,
    findMessageInsertIndex,
    mergeSortedMessageKeys,
    getCurrentSortedMessageKeys
  }
}
