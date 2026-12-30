import type { IContent, MatrixClient, Room, RoomMember } from '@/services/matrix/sdk'
import { Direction, EventType, MatrixEvent } from '@/services/matrix/sdk'
import { offlineQueueService } from '@/services/offline/OfflineQueueService'
import { createLogger } from '@/utils/Logger'
import { readErrcode } from '@/utils/matrixErrcode'
import { unknownToObject } from '@/utils/typeGuard'
import { forceDiscardRoomSession } from '../crypto/forceDiscardRoomSession'
import { matrixClientService } from '../MatrixClientService'

const logger = createLogger('MembershipService')

import {
  DEFAULT_MEMBERSHIP_EVENTS_LIMIT,
  DEFAULT_RECENT_MEMBER_CHANGES_LIMIT,
  MAX_MEMBERSHIP_EVENTS_LIMIT,
  MAX_RECENT_MEMBER_CHANGES_LIMIT,
  type MembershipEventsOutcome,
  normalizeMembershipEvent,
  normalizeRecentMemberChange,
  type RecentMemberChangesOutcome,
  type RoomMembershipEvent,
  type RoomRecentMemberChange
} from './membershipEventsTypes'

export type {
  MembershipEventsOutcome,
  RecentMemberChangesOutcome,
  RoomMembershipEvent,
  RoomRecentMemberChange
} from './membershipEventsTypes'

/**
 * Room membership domain service.
 *
 * Covers the join/leave/invite/kick/ban/unban/forget/knock lifecycle.
 * Extracted from `MatrixRoomService` as part of the P1-1 split.
 */
export class MatrixRoomMembershipService {
  private getClient(prefix = true) {
    const client = matrixClientService.getClient()
    if (!client) throw new Error(prefix ? '[MatrixRoom] 客户端未初始化' : '客户端未初始化')
    return client
  }

  /** 加入房间，离线时入队 */
  async joinRoom(roomId: string): Promise<Room> {
    if (!navigator.onLine) {
      offlineQueueService.enqueue('membership', roomId, { roomId, type: 'join' })
      logger.info(`[MatrixRoom] 离线状态，已将加入房间入队: ${roomId}`)
      // 返回一个模拟的 Room 对象或抛出特定错误供上层处理
      return { roomId } as Room
    }

    try {
      return await matrixClientService.joinRoom(roomId)
    } catch (err) {
      logger.error(`[MatrixRoom] 加入房间失败: ${err}`)
      throw err
    }
  }

  /** 离开房间，离线时入队 */
  async leaveRoom(roomId: string): Promise<void> {
    if (!navigator.onLine) {
      offlineQueueService.enqueue('membership', roomId, { roomId, type: 'leave' })
      logger.info(`[MatrixRoom] 离线状态，已将离开房间入队: ${roomId}`)
      return
    }

    try {
      await matrixClientService.leaveRoom(roomId)
    } catch (err) {
      logger.error(`[MatrixRoom] 离开房间失败: ${err}`)
      throw err
    }
  }

  /**
   * 解散群聊：写 `m.room.tombstone`、移除其他成员并由群主退出房间。
   *
   * Matrix 客户端协议没有独立的删除房间接口，群主解散需由客户端完成三步：
   * 1. 逐个踢出 join/invite 成员（单个失败仅告警，不阻断解散）；
   * 2. 写入 `m.room.tombstone` 标记房间已解散；
   * 3. 群主退出房间并轮换 outbound Megolm 会话。
   *
   * 离线时不入队（多步操作无法可靠重放），直接拒绝。
   */
  async dissolveRoom(roomId: string, reason?: string): Promise<void> {
    if (!navigator.onLine) {
      logger.warn(`[MatrixRoom] 离线状态，无法解散房间: ${roomId}`)
      throw new Error('离线状态下无法解散房间')
    }

    const client = this.getClient(false)
    try {
      const room = client.getRoom(roomId)
      if (!room) throw new Error('房间不存在')
      const selfId = client.getUserId()
      if (!selfId) throw new Error('当前用户未初始化')

      const targets = [...room.getMembersWithMembership('join'), ...room.getMembersWithMembership('invite')].filter(
        (member) => member.userId !== selfId
      )

      for (const target of targets) {
        try {
          await client.kick(roomId, target.userId, reason)
        } catch (err) {
          logger.warn(`[MatrixRoom] 解散群聊时移除成员失败，继续执行: ${target.userId} <- ${roomId}: ${err}`)
        }
      }

      await client.sendStateEvent(
        roomId,
        'm.room.tombstone',
        { body: reason ?? 'This room has been dissolved', replacement_room: '' },
        ''
      )
      await matrixClientService.leaveRoom(roomId)
      await forceDiscardRoomSession(client, roomId)
      logger.info(`[MatrixRoom] 解散房间成功: ${roomId}`)
    } catch (err) {
      logger.error(`[MatrixRoom] 解散房间失败: ${err}`)
      throw err
    }
  }

  /** 邀请用户加入房间，离线时入队 */
  async inviteUser(roomId: string, userId: string): Promise<void> {
    if (!navigator.onLine) {
      offlineQueueService.enqueue('membership', roomId, { roomId, userId, type: 'invite' })
      logger.info(`[MatrixRoom] 离线状态，已将邀请用户入队: ${userId} -> ${roomId}`)
      return
    }

    const client = this.getClient(false)
    try {
      await client.invite(roomId, userId)
      logger.info(`[MatrixRoom] 邀请用户成功: ${userId} -> ${roomId}`)
    } catch (err) {
      logger.error(`[MatrixRoom] 邀请用户失败: ${err}`)
      throw err
    }
  }

  /** 将用户踢出房间，可附原因 */
  async kickUser(roomId: string, userId: string, reason?: string): Promise<void> {
    if (!navigator.onLine) {
      offlineQueueService.enqueue('membership', roomId, { roomId, userId, reason, type: 'kick' })
      logger.info(`[MatrixRoom] 离线状态，已将踢出用户入队: ${userId} <- ${roomId}`)
      return
    }

    const client = this.getClient(false)
    try {
      await client.kick(roomId, userId, reason)
      this.applyLocalMembershipState(client, roomId, userId, 'leave')
      await forceDiscardRoomSession(client, roomId)
      logger.info(`[MatrixRoom] 踢出用户成功: ${userId} <- ${roomId}`)
    } catch (err) {
      logger.error(`[MatrixRoom] 踢出用户失败: ${err}`)
      throw err
    }
  }

  /** 封禁用户，可附原因 */
  async banUser(roomId: string, userId: string, reason?: string): Promise<void> {
    if (!navigator.onLine) {
      offlineQueueService.enqueue('membership', roomId, { roomId, userId, reason, type: 'ban' })
      logger.info(`[MatrixRoom] 离线状态，已将封禁用户入队: ${userId} <- ${roomId}`)
      return
    }

    const client = this.getClient(false)
    try {
      await client.ban(roomId, userId, reason)
      this.applyLocalMembershipState(client, roomId, userId, 'ban')
      await forceDiscardRoomSession(client, roomId)
      logger.info(`[MatrixRoom] 封禁用户成功: ${userId} <- ${roomId}`)
    } catch (err) {
      logger.error(`[MatrixRoom] 封禁用户失败: ${err}`)
      throw err
    }
  }

  /**
   * 踢出/封禁成功后，SDK 的本地房间状态要等下一次 sync 才更新；
   * 立即合成一条本地 m.room.member 状态事件，保证成员面板与抽屉马上不再显示该成员（D-04/D-10）。
   */
  private applyLocalMembershipState(
    client: MatrixClient,
    roomId: string,
    userId: string,
    membership: 'leave' | 'ban'
  ): void {
    try {
      const room = client.getRoom(roomId)
      if (!room) return
      const member = room.getMember(userId)
      const existingContent: IContent = member?.events?.member?.getContent?.() ?? {}
      const event = new MatrixEvent({
        type: EventType.RoomMember,
        room_id: roomId,
        state_key: userId,
        sender: client.getUserId() ?? userId,
        event_id: `$local-membership-${membership}-${userId}-${Date.now()}`,
        origin_server_ts: Date.now(),
        content: {
          ...existingContent,
          membership
        }
      })
      room.getLiveTimeline().getState(Direction.Forward)?.setStateEvents([event])
    } catch (err) {
      logger.warn(`[MatrixRoom] 本地更新成员状态失败: ${userId} <- ${roomId}: ${err}`)
    }
  }

  /** 解除用户封禁 */
  async unbanUser(roomId: string, userId: string): Promise<void> {
    if (!navigator.onLine) {
      offlineQueueService.enqueue('membership', roomId, { roomId, userId, type: 'unban' })
      logger.info(`[MatrixRoom] 离线状态，已将解封用户入队: ${userId} <- ${roomId}`)
      return
    }

    const client = this.getClient(false)
    try {
      await client.unban(roomId, userId)
      logger.info(`[MatrixRoom] 解封用户成功: ${userId} <- ${roomId}`)
    } catch (err) {
      logger.error(`[MatrixRoom] 解封用户失败: ${err}`)
      throw err
    }
  }

  /** 忘记房间 */
  async forgetRoom(roomId: string): Promise<void> {
    const client = this.getClient()
    try {
      await client.forget(roomId)
      logger.info(`[MatrixRoom] 忘记房间成功: ${roomId}`)
    } catch (err) {
      logger.error(`[MatrixRoom] 忘记房间失败: ${err}`)
      throw err
    }
  }

  /** 敲门申请加入房间 */
  async knockRoom(roomId: string, reason?: string, viaServers?: string[]): Promise<{ room_id: string }> {
    const client = this.getClient()
    try {
      const result = await client.knockRoom(roomId, {
        ...(reason !== undefined ? { reason } : {}),
        ...(viaServers !== undefined ? { viaServers } : {})
      })
      logger.info(`[MatrixRoom] 敲门房间成功: ${roomId}`)
      return result
    } catch (err) {
      logger.error(`[MatrixRoom] 敲门房间失败: ${err}`)
      throw err
    }
  }

  /** 通过房间 ID 或别名加入房间 */
  async joinRoomByAlias(roomIdOrAlias: string, serverName?: string[]): Promise<{ room_id: string }> {
    const client = this.getClient()
    try {
      const room = await client.joinRoom(
        roomIdOrAlias,
        serverName && serverName.length > 0 ? { viaServers: serverName } : undefined
      )
      logger.info(`[MatrixRoom] 通过别名加入房间成功: ${roomIdOrAlias}`)
      return { room_id: room.roomId }
    } catch (err) {
      logger.error(`[MatrixRoom] 通过别名加入房间失败: ${err}`)
      throw err
    }
  }

  /**
   * 获取房间中已邀请（invite）的成员列表
   *
   * @param roomId - 房间 ID
   * @returns 已邀请成员列表，房间不存在时返回空数组
   */
  async getInvitedMembers(roomId: string): Promise<RoomMember[]> {
    const client = this.getClient(false)
    const room = client.getRoom(roomId)
    if (!room) {
      logger.warn(`[MatrixRoom] 获取邀请成员列表时房间不存在: ${roomId}`)
      return []
    }
    return room.getMembersWithMembership('invite')
  }

  /**
   * 获取房间中被封禁（ban）的成员列表
   *
   * @param roomId - 房间 ID
   * @returns 被封禁成员列表，房间不存在时返回空数组
   */
  async getBannedMembers(roomId: string): Promise<RoomMember[]> {
    const client = this.getClient(false)
    const room = client.getRoom(roomId)
    if (!room) {
      logger.warn(`[MatrixRoom] 获取封禁成员列表时房间不存在: ${roomId}`)
      return []
    }
    return room.getMembersWithMembership('ban')
  }

  /**
   * 从 SDK 已加载时间线收集 m.room.member 变更（服务端无历史记录时的回退数据源）。
   * 结果按时间倒序去重，最多返回 limit 条。
   */
  private collectTimelineMembershipRecords(roomId: string, limit: number): RoomRecentMemberChange[] {
    const client = matrixClientService.getClient()
    const room = typeof client?.getRoom === 'function' ? client.getRoom(roomId) : undefined
    if (!room) return []

    type TimelineLike = { getEvents?: () => MatrixEvent[] }
    type TimelineSetLike = { getTimelines?: () => TimelineLike[] }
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

  private collectMembershipEventsFromTimeline(roomId: string, limit: number): RoomMembershipEvent[] {
    return this.collectTimelineMembershipRecords(roomId, limit).map((item) => ({
      eventId: item.eventId,
      sender: item.sender,
      userId: item.userId,
      membership: item.membership,
      timestamp: item.timestamp
    }))
  }

  /**
   * 获取房间成员关系变更历史（ROOM-03，只读）。
   *
   * 走 SDK `RoomMemberManager.getMembershipEvents`（POST 端点），`limit` 收敛到
   * 1..1000；端点缺失（`M_UNRECOGNIZED`）归 `unsupported`，其余失败归 `error`，
   * 与「没有变更记录」的空态严格区分。
   */
  async getMembershipEvents(
    roomId: string,
    limit: number = DEFAULT_MEMBERSHIP_EVENTS_LIMIT
  ): Promise<MembershipEventsOutcome> {
    const safeLimit = Math.min(
      MAX_MEMBERSHIP_EVENTS_LIMIT,
      Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : DEFAULT_MEMBERSHIP_EVENTS_LIMIT))
    )
    try {
      const client = this.getClient()
      const result = await client.getRoomMemberManager().getMembershipEvents(roomId, { limit: safeLimit })
      const record = unknownToObject(result)
      const list = record && Array.isArray(record.events) ? record.events : []
      const events = list.map(normalizeMembershipEvent).filter((item): item is RoomMembershipEvent => item !== null)
      if (events.length > 0) return { status: 'ok', events }
      // 服务端无历史表时返回空列表：回退到 SDK 已加载时间线中的 m.room.member 事件，
      // 让成员变更历史在既有同步数据上可用，不新增后端接口。
      const fallback = this.collectMembershipEventsFromTimeline(roomId, safeLimit)
      return fallback.length > 0 ? { status: 'ok', events: fallback } : { status: 'empty' }
    } catch (err) {
      if (readErrcode(err) === 'M_UNRECOGNIZED') {
        logger.warn(`[MatrixRoom] 服务器不支持成员变更历史查询: ${err}`)
        return { status: 'unsupported' }
      }
      logger.warn(`[MatrixRoom] 获取成员变更历史失败: ${err}`)
      return { status: 'error' }
    }
  }

  /**
   * 获取房间最近的成员关系变更（ROOM-03，只读）。
   *
   * 走 SDK `RoomMemberManager.getRoomMembersRecent`（GET 端点），返回的 `chunk` 已带
   * `display_name` / `avatar_url`，适合列表直出；`limit` 收敛到 1..50（提示区用途）。
   * 端点缺失（`M_UNRECOGNIZED`）归 `unsupported`，其余失败归 `error`，与「最近无变更」严格区分。
   */
  async getRecentMemberChanges(
    roomId: string,
    limit: number = DEFAULT_RECENT_MEMBER_CHANGES_LIMIT
  ): Promise<RecentMemberChangesOutcome> {
    const safeLimit = Math.min(
      MAX_RECENT_MEMBER_CHANGES_LIMIT,
      Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : DEFAULT_RECENT_MEMBER_CHANGES_LIMIT))
    )
    try {
      const client = this.getClient()
      const result = await client.getRoomSummaryManager().members.getRoomMembersRecent(roomId, { limit: safeLimit })
      const record = unknownToObject(result)
      const list = record && Array.isArray(record.chunk) ? record.chunk : []
      const changes = list
        .map(normalizeRecentMemberChange)
        .filter((item): item is RoomRecentMemberChange => item !== null)
      if (changes.length > 0) return { status: 'ok', changes }
      const fallback = this.collectTimelineMembershipRecords(roomId, safeLimit)
      return fallback.length > 0 ? { status: 'ok', changes: fallback } : { status: 'empty' }
    } catch (err) {
      if (readErrcode(err) === 'M_UNRECOGNIZED') {
        logger.warn(`[MatrixRoom] 服务器不支持最近成员变更查询: ${err}`)
        return { status: 'unsupported' }
      }
      logger.warn(`[MatrixRoom] 获取最近成员变更失败: ${err}`)
      return { status: 'error' }
    }
  }
}

export const matrixRoomMembershipService = new MatrixRoomMembershipService()
