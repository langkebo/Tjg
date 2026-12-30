/**
 * MatrixClientRoom — 房间操作协作类
 *
 * 承载 MatrixClientService 的房间相关职责：
 * - getRooms / getRoom：从 client.store 查询房间
 * - createRoom / joinRoom / leaveRoom：房间生命周期操作
 * - canManageSpace：基于 power level 判断空间管理权限
 *
 * 通过 deps 注入主类持有的协作模块（connectionManager），
 * 不再让主类直接承载这些方法的实现细节。
 */
import { useI18nGlobal } from '@/services/i18n'
import type { IContent, ICreateRoomOpts, MatrixClient, Room } from '@/services/matrix/sdk'
import { Direction, MatrixEvent, RoomEvent } from '@/services/matrix/sdk'
import { createLogger } from '@/utils/Logger'
import type { MatrixConnectionManager } from './MatrixConnectionManager'
import { safeGet } from './MatrixRequestHelper'

const logger = createLogger('MatrixClient')

/** Room 子服务依赖的主类协作模块集合 */
interface MatrixClientRoomDeps {
  readonly connectionManager: MatrixConnectionManager
  /**
   * 订阅房间到滑窗同步（可选，缺失时退化为不订阅）。
   *
   * 建/入房后必须在 `waitForRoom` **之前**调用：服务端只对「订阅集合变化」的房间强制
   * `initial: true`，而 SDK 对 store 里没有的房间必须看到 `initial` 才肯建实例。
   * 不订阅就会出现「房间建成功了但 5s 内取不到实例」。
   *
   * @returns 是否已下发到 SDK；`false` 表示实例未就绪（排队等 `create()` 重放）或下发失败。
   */
  readonly subscribeRoomForSync?: (roomId: string) => boolean
}

/** 默认空间管理员（moderator）power level 阈值 */
const DEFAULT_MODERATOR_POWER_LEVEL = 50

/**
 * 房间操作协作类。
 *
 * 不持有自己的可变状态——所有状态都委托给 deps 中的 connectionManager。
 */
export class MatrixClientRoom {
  /** 接受邀请后保存的权威自身成员事件，用于抵御滑窗同步下发的过期 invite 状态 */
  private readonly authoritativeJoinEvents = new WeakMap<Room, MatrixEvent>()
  private readonly guardedRooms = new WeakSet<Room>()
  private readonly restoringRooms = new WeakSet<Room>()

  constructor(private readonly deps: MatrixClientRoomDeps) {}

  /** 获取所有房间列表
   */
  getRooms(): Room[] {
    return this.deps.connectionManager.getClient()?.getRooms() ?? []
  }

  /** 获取指定房间实例
   */
  getRoom(roomId: string): Room | null {
    return this.deps.connectionManager.getClient()?.getRoom(roomId) ?? null
  }

  /** 创建房间
   */
  async createRoom(options: ICreateRoomOpts): Promise<Room> {
    const client = this.deps.connectionManager.getClient()
    if (!client) {
      throw new Error(useI18nGlobal().t('matrix_error.common.client_not_initialized'))
    }

    try {
      const response = await client.createRoom(options)
      logger.info(`创建房间成功: ${response.room_id}`)
      // SDK 的 createRoom 只发 HTTP 请求返回 { room_id }，不会立即写入 client.store。
      // 房间进入 store 依赖 sync 循环在后续 sync 响应中处理（sync.ts:1687 storeRoom）。
      // 但增量同步里服务端对新房间给的是 `initial: false`，SlidingSyncSdk 会直接丢弃，
      // 所以必须先订阅（服务端据此强制 initial=true），再等它进 store。
      this.deps.subscribeRoomForSync?.(response.room_id)
      const room = await this.waitForRoom(client, response.room_id, 5000)
      if (!room) {
        throw new Error(useI18nGlobal().t('matrix_error.client.room_instance_failed_after_create'))
      }
      return room
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      logger.error(`创建房间失败: ${errorMessage}`)
      throw err
    }
  }

  /**
   * 轮询等待 client.store 中出现指定 roomId 的 Room 实例。
   *
   * SDK createRoom/joinRoom 返回后，房间不会立即进入 store，必须等 sync 循环处理。
   * 此方法以 100ms 间隔轮询，直到房间出现或超时。
   */
  private async waitForRoom(client: MatrixClient | null, roomId: string, timeoutMs = 5000): Promise<Room | null> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const room = client?.getRoom(roomId)
      if (room) return room
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return client?.getRoom(roomId) ?? null
  }

  /**
   * 邀请房接受后从服务端拉取完整状态并写入 SDK RoomState。
   *
   * 仅补 `updateMyMembership('join')` 不够：SDK 的 currentState 仍停留在 stripped
   * invite_state（自身成员事件为 invite、缺少其他成员），后续任意 recalculate()
   * 会把成员关系翻回 invite，且成员列表/加密目标设备都不完整。这里用 `/state`
   * 的真实事件覆盖本地状态后再重算。
   */
  private async refreshRoomStateFromServer(
    room: Room,
    roomId: string,
    myUserId?: string | null
  ): Promise<MatrixEvent | null> {
    try {
      const rawEvents = await safeGet<unknown[]>(`/rooms/${encodeURIComponent(roomId)}/state`)
      if (!Array.isArray(rawEvents) || rawEvents.length === 0) return null

      const stateEvents = rawEvents
        .filter(
          (event): event is Record<string, unknown> =>
            !!event && typeof event === 'object' && typeof (event as Record<string, unknown>).type === 'string'
        )
        .map(
          (event) =>
            new MatrixEvent({
              type: String(event.type),
              state_key: typeof event.state_key === 'string' ? event.state_key : '',
              content: (event.content ?? {}) as IContent,
              event_id: typeof event.event_id === 'string' ? event.event_id : `$state-refresh-${Date.now()}`,
              sender: typeof event.sender === 'string' ? event.sender : '',
              room_id: roomId,
              origin_server_ts: typeof event.origin_server_ts === 'number' ? event.origin_server_ts : Date.now()
            })
        )
      if (stateEvents.length === 0) return null

      const state = room.getLiveTimeline?.().getState?.(Direction.Forward) ?? room.currentState
      state?.setStateEvents?.(stateEvents)
      // 服务端滑窗摘要可能缓存旧的 joined_member_count（邀请态为 1），用全量状态重算覆盖
      const joinedCount = stateEvents.reduce((count, event) => {
        return event.getType() === 'm.room.member' && event.getContent().membership === 'join' ? count + 1 : count
      }, 0)
      state?.setJoinedMemberCount?.(joinedCount)
      room.recalculate?.()
      logger.info(`邀请房加入后已从服务端刷新房间状态: ${roomId}（${stateEvents.length} 条）`)

      const selfEvent = myUserId
        ? stateEvents.find((event) => event.getType() === 'm.room.member' && event.getStateKey() === myUserId)
        : undefined
      return selfEvent?.getContent().membership === 'join' ? (selfEvent ?? null) : null
    } catch (err) {
      logger.warn(`邀请房加入后刷新房间状态失败: ${roomId} ${err}`)
      return null
    }
  }

  /**
   * 防止滑窗同步下发的过期 invite 成员事件把刚加入的房间翻回 invited。
   *
   * 服务端滑动同步的房间状态快照在成员 join 后可能仍是旧的 invite 状态；SDK 在
   * 下一次把该状态应用到 currentState 时会触发 recalculate() 并发出 MyMembership(invite)。
   * 这里记住 /state 返回的权威 join 事件，一旦检测到回退立即写回并重算。
   */
  private installJoinStateGuard(room: Room, selfJoinEvent: MatrixEvent): void {
    this.authoritativeJoinEvents.set(room, selfJoinEvent)
    if (this.guardedRooms.has(room)) return
    if (typeof room.on !== 'function') return
    this.guardedRooms.add(room)

    room.on(RoomEvent.MyMembership, (_changedRoom: Room, membership: string) => {
      if (membership !== 'invite') return
      const authoritative = this.authoritativeJoinEvents.get(room)
      if (!authoritative || this.restoringRooms.has(room)) return
      this.restoringRooms.add(room)
      try {
        room.currentState?.setStateEvents?.([authoritative])
        room.recalculate?.()
        room.updateMyMembership('join')
        logger.warn(`检测到过期邀请状态回退，已恢复本地加入状态: ${room.roomId}`)
      } finally {
        this.restoringRooms.delete(room)
      }
    })
  }

  /**
   * 等待指定房间进入客户端 store（供外部自行调用 client.createRoom 后补齐同步等待）。
   * 测试桩或尚未初始化的客户端没有 getRoom 时立即返回 null，避免无意义轮询。
   */
  async waitForRoomAvailable(roomId: string, timeoutMs = 5000): Promise<Room | null> {
    const client = this.deps.connectionManager.getClient()
    if (!client || typeof client.getRoom !== 'function') return null
    return this.waitForRoom(client, roomId, timeoutMs)
  }

  /** 加入房间
   */
  async joinRoom(roomId: string): Promise<Room> {
    const client = this.deps.connectionManager.getClient()
    if (!client) {
      throw new Error(useI18nGlobal().t('matrix_error.common.client_not_initialized'))
    }

    try {
      // 接受邀请前房间通常已在 store 中（invite 状态），此时订阅集合未变化，
      // 服务端不会重新下发 initial 全量状态，SDK 里只有 stripped invite_state。
      const existingRoom = client.getRoom(roomId)
      const wasInvite = existingRoom?.getMyMembership?.() === 'invite'

      await client.joinRoom(roomId)
      logger.info(`加入房间成功: ${roomId}`)
      // 与 createRoom 同理：先订阅拿到强制 initial，再等 sync 把房间写进 store
      this.deps.subscribeRoomForSync?.(roomId)
      const room = await this.waitForRoom(client, roomId, 5000)
      if (!room) {
        throw new Error(useI18nGlobal().t('matrix_error.client.room_instance_failed_after_join'))
      }
      if (wasInvite) {
        const selfJoinEvent = await this.refreshRoomStateFromServer(room, roomId, client.getUserId())
        if (selfJoinEvent) this.installJoinStateGuard(room, selfJoinEvent)
      }
      // SDK 只在滑窗同步路径更新本地 selfMembership；客户端主动 join 时（尤其是
      // 房间已以 invite 状态存在于 store）不会刷新，导致 getMyMembership() 仍返回
      // invite，UI 误判为只读房间。这里按 SDK 公共 API 补齐本地成员关系。
      room.updateMyMembership('join')
      return room
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : useI18nGlobal().t('matrix_error.client.join_room_failed')
      logger.error(errorMessage)
      throw err
    }
  }

  /** 离开房间
   */
  async leaveRoom(roomId: string): Promise<void> {
    const client = this.deps.connectionManager.getClient()
    if (!client) {
      throw new Error(useI18nGlobal().t('matrix_error.common.client_not_initialized'))
    }

    try {
      await client.leave(roomId)
      const room = client.getRoom(roomId)
      if (room) this.authoritativeJoinEvents.delete(room)
      logger.info(`离开房间成功: ${roomId}`)
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : useI18nGlobal().t('matrix_error.client.leave_room_failed')
      logger.error(errorMessage)
      throw err
    }
  }

  /** 判断当前用户是否有空间管理权限
   */
  canManageSpace(spaceId: string): boolean {
    const client = this.deps.connectionManager.getClient()
    if (!client || !spaceId) return false

    const userId = client.getUserId()
    const room = client.getRoom(spaceId)
    if (!userId || !room || room.getMyMembership?.() !== 'join') {
      return false
    }

    const member = room.getMember(userId) ?? room.currentState?.getMember?.(userId)
    const powerLevel =
      member?.powerLevel ?? (member as { getPowerLevel?: () => number } | undefined)?.getPowerLevel?.() ?? 0
    return powerLevel >= DEFAULT_MODERATOR_POWER_LEVEL
  }
}
