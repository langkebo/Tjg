import type { Ref } from 'vue'
import type { useSessionUnreadStore } from '@/stores/domains/chat/sessionUnread'
import type { useUserStore } from '@/stores/domains/user/user'

export interface UnreadDetail {
  total: number
  highlight: number
  silent: boolean
}

/** 生成会话未读详情（total/highlight/silent）的读写与本地已读水位判定 helper。 */
export function createSessionUnreadDetailHelpers(
  unreadDetail: Ref<Record<string, UnreadDetail>>,
  userStore: ReturnType<typeof useUserStore>,
  sessionUnreadStore: ReturnType<typeof useSessionUnreadStore>
) {
  const writeUnreadDetail = (roomId: string, detail: UnreadDetail | null) => {
    if (!roomId) return
    if (!detail) {
      if (!(roomId in unreadDetail.value)) return
      const next = { ...unreadDetail.value }
      delete next[roomId]
      unreadDetail.value = next
      return
    }
    const previous = unreadDetail.value[roomId]
    if (
      previous &&
      previous.total === detail.total &&
      previous.highlight === detail.highlight &&
      previous.silent === detail.silent
    ) {
      return
    }
    unreadDetail.value = { ...unreadDetail.value, [roomId]: detail }
  }

  const getUnreadDetail = (roomId: string): UnreadDetail | null => {
    if (!roomId) return null
    return unreadDetail.value[roomId] ?? null
  }

  /**
   * 本机是否已读到会话最新消息（已读水位 >= 会话活跃时间）。
   *
   * synapse-rust 的 `unread_count` 与同步 `unread_notifications` 在本机阅读后可能不下降
   * （服务端记账延迟或未消费 m.read）。刚清零过角标的房间直接采信服务端旧计数会把角标
   * 弹回去，因此与 `sessionUnread.apply` 情况 1/3 保持同一判据，把陈旧的服务端计数钳制为 0。
   */
  const isLocallyReadLatest = (roomId: string, activeTime: number): boolean => {
    const uid = userStore.userInfo?.uid
    const lastReadTime = (uid ? sessionUnreadStore.lastReadActiveTimeStore[uid]?.[roomId] : 0) || 0
    return lastReadTime > 0 && activeTime <= lastReadTime
  }

  return { writeUnreadDetail, getUnreadDetail, isLocallyReadLatest }
}
