import { unknownToObject } from '@/utils/typeGuard'

/** 房间成员关系变更事件（ROOM-03）。 */
export interface RoomMembershipEvent {
  eventId: string
  /** 发起变更的用户 */
  sender: string
  /** 被变更的成员 */
  userId: string
  /** join / leave / invite / ban / knock 等 */
  membership: string
  /** 事件时间戳（毫秒），缺失时为 0 */
  timestamp: number
}

export type MembershipEventsOutcome =
  /** 端点存在且返回了至少一条事件 */
  | { status: 'ok'; events: RoomMembershipEvent[] }
  /** 端点存在但房间没有成员变更记录 */
  | { status: 'empty' }
  /** 端点不存在（该 homeserver 不支持） */
  | { status: 'unsupported' }
  /** 端点存在但本次读取失败（无权限、网络错误等） */
  | { status: 'error' }

/** 房间最近成员变更条目（ROOM-03 `GET …/members/recent`）。 */
export interface RoomRecentMemberChange {
  userId: string
  displayName: string
  avatarUrl: string
  /** join / leave / invite / ban / knock 等 */
  membership: string
  eventId: string
  /** 发起变更的用户 */
  sender: string
  /** 变更时间戳（毫秒），缺失时为 0 */
  timestamp: number
}

export type RecentMemberChangesOutcome =
  /** 端点存在且返回了至少一条变更 */
  | { status: 'ok'; changes: RoomRecentMemberChange[] }
  /** 端点存在但最近没有成员变更记录 */
  | { status: 'empty' }
  /** 端点不存在（该 homeserver 不支持） */
  | { status: 'unsupported' }
  /** 端点存在但本次读取失败（无权限、网络错误等） */
  | { status: 'error' }

export const DEFAULT_MEMBERSHIP_EVENTS_LIMIT = 100
export const MAX_MEMBERSHIP_EVENTS_LIMIT = 1000
export const DEFAULT_RECENT_MEMBER_CHANGES_LIMIT = 8
export const MAX_RECENT_MEMBER_CHANGES_LIMIT = 50

/** 归一化服务端成员变更事件载荷，缺少必要字段时返回 null。 */
export function normalizeMembershipEvent(raw: unknown): RoomMembershipEvent | null {
  const record = unknownToObject(raw)
  if (!record) return null
  const content = unknownToObject(record.content)
  const eventId = typeof record.event_id === 'string' ? record.event_id : ''
  const sender = typeof record.sender === 'string' ? record.sender : ''
  const userId = typeof record.state_key === 'string' ? record.state_key : ''
  const membership = content && typeof content.membership === 'string' ? content.membership : ''
  if (!eventId || !userId || !membership) return null
  const timestamp =
    typeof record.origin_server_ts === 'number' && Number.isFinite(record.origin_server_ts)
      ? record.origin_server_ts
      : 0
  return { eventId, sender, userId, membership, timestamp }
}

/** 归一化最近成员变更条目，缺少必要字段时返回 null。 */
export function normalizeRecentMemberChange(raw: unknown): RoomRecentMemberChange | null {
  const record = unknownToObject(raw)
  if (!record) return null
  const userId = typeof record.user_id === 'string' ? record.user_id : ''
  const membership = typeof record.membership === 'string' ? record.membership : ''
  if (!userId || !membership) return null
  return {
    userId,
    displayName: typeof record.display_name === 'string' ? record.display_name : '',
    avatarUrl: typeof record.avatar_url === 'string' ? record.avatar_url : '',
    membership,
    eventId: typeof record.event_id === 'string' ? record.event_id : '',
    sender: typeof record.sender === 'string' ? record.sender : '',
    timestamp:
      typeof record.origin_server_ts === 'number' && Number.isFinite(record.origin_server_ts)
        ? record.origin_server_ts
        : 0
  }
}
