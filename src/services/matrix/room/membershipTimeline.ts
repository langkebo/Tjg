import { unknownToObject } from '@/utils/typeGuard'
import { matrixClientService } from '../MatrixClientService'
import type { RoomMembershipEvent, RoomRecentMemberChange } from './membershipEventsTypes'

type TimelineLike = { getEvents?: () => import('@/services/matrix/sdk').MatrixEvent[] }
type TimelineSetLike = { getTimelines?: () => TimelineLike[] }

/**
 * 从 SDK 已加载时间线收集 m.room.member 变更（服务端无历史记录时的回退数据源）。
 * 结果按时间倒序去重，最多返回 limit 条。
 */
export const collectTimelineMembershipRecords = (roomId: string, limit: number): RoomRecentMemberChange[] => {
  const client = matrixClientService.getClient()
  const room = typeof client?.getRoom === 'function' ? client.getRoom(roomId) : undefined
  if (!room) return []

  const roomLike: { roomId: string; getUnfilteredTimelineSet?: () => TimelineSetLike } = room
  const timelineSet = roomLike.getUnfilteredTimelineSet?.()
  const timelines = timelineSet?.getTimelines?.() ?? []
  const records = new Map<string, RoomRecentMemberChange>()

  for (const timeline of timelines) {
    for (const event of timeline.getEvents?.() ?? []) {
      if (event.getType() !== 'm.room.member') continue
      const eventId = event.getId() ?? ''
      const userId = event.getStateKey() ?? ''
      const content = unknownToObject(event.getContent())
      const membership = content && typeof content.membership === 'string' ? content.membership : ''
      if (!eventId || !userId || !membership || records.has(eventId)) continue

      const member = typeof room.getMember === 'function' ? room.getMember(userId) : undefined
      const displayName =
        (content && typeof content.displayname === 'string' ? content.displayname : '') || member?.name || ''
      const avatarUrl =
        (content && typeof content.avatar_url === 'string' ? content.avatar_url : '') ||
        (typeof member?.getMxcAvatarUrl === 'function' ? (member.getMxcAvatarUrl() ?? '') : '')
      records.set(eventId, {
        userId,
        displayName,
        avatarUrl,
        membership,
        eventId,
        sender: event.getSender() ?? '',
        timestamp: event.getTs() ?? 0
      })
    }
  }

  return [...records.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, limit)
}

/** 从时间线记录映射出成员变更事件列表 */
export const collectMembershipEventsFromTimeline = (roomId: string, limit: number): RoomMembershipEvent[] => {
  return collectTimelineMembershipRecords(roomId, limit).map((item) => ({
    eventId: item.eventId,
    sender: item.sender,
    userId: item.userId,
    membership: item.membership,
    timestamp: item.timestamp
  }))
}
