import type { RoomTypeEnum } from '@/enums/room'
import type { MatrixClient } from '@/services/matrix/sdk'

export interface RoomSession {
  roomId: string
  name: string
  avatar: string
  type: RoomTypeEnum
  unreadCount: number
  activeTime: number
  /** DM 对方用户 MXID（单聊时填充，供下游按 counterpart 去重；历史重复 DM 房间靠它合并） */
  detailId?: string
  account?: string
  /** 当前用户在该房间的成员状态；invite 时列表展示「接受/拒绝邀请」 */
  membership?: 'join' | 'leave' | 'invite' | 'ban' | 'knock' | undefined
}

export interface VisibleRoomSession extends RoomSession {
  isFavorite: boolean
}

/**
 * `RoomEvent.Timeline` 的第 5 个参数：`timeline` 表示事件落在哪条时间线，
 * 讨论串时间线的 `getTimelineSet().thread` 非空，用于区分主时间线（D14）。
 */
export interface TimelineEventData {
  timeline?: {
    getTimelineSet?: () => { thread?: unknown } | undefined
  }
}

/**
 * 在某个 client 实例上挂监听器，返回卸载函数。
 *
 * client 会在 forceReconnect / token 刷新 / 冷启动恢复时被重建，旧实例上的监听器
 * 随之失效；若不在新实例上重放，实时消息永远进不了 store（表现为「收不到别人发的消息」）。
 */
export type ClientListenerBinder = (client: MatrixClient) => () => void
