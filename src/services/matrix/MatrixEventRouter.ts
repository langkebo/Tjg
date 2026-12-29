/**
 * MatrixEventRouter — 事件路由 + 房间监听器管理深模块
 *
 * 职责：
 * - 管理 SDK 事件监听器的注册与注销（sync/room/room_timeline/redaction/decrypted/typing/receipt/to_device）
 * - 管理 Room 级别监听器（Room.name / RoomState.events）+ setMaxListeners(30)
 * - 订阅 SlidingSync Lifecycle 事件（通过 syncManager 封装）
 * - 提供外部事件系统（on/off/emit）供消费者订阅
 * - 转发 timeline/redaction 事件到 Worker（搜索索引更新）
 *
 * 不负责：
 * - 连接状态映射（由 ConnectionManager 负责）
 * - Crypto 状态追踪（由 MatrixCryptoStateTracker 负责）
 *
 * @see codebase-design — 深模块：setup/detach/on/off/emit 小接口 + 复杂监听器管理实现
 */

import { useMitt } from '@/composables/common/useMitt'
import { MittEnum } from '@/enums'
import { matrixWorkerHost } from '@/services/matrix/MatrixWorkerHost'
import type { SearchEventDoc } from '@/workers/matrixWorkerTypes'
import { SearchEventBatcher } from './eventRouterSearchBatcher'
import type { MatrixSyncManager } from './MatrixSyncManager'
import { BURN_READ_TO_DEVICE_EVENT, type BurnReadToDeviceContent } from './messaging/burnReadSignal'
import { reconcileRoomMetadataState } from './room/reconcileRoomMetadataState'
import type { MatrixClient, MatrixEvent, Room } from './sdk'
import { ClientEvent, MatrixEventEvent, RoomEvent, RoomMemberEvent, SlidingSyncState } from './sdkRuntimeConstants'

/** 同步状态处理回调（由 facade 设置，委托给 ConnectionManager） */
type SyncStateHandler = (state: string, prevState?: string, data?: unknown) => void

/** SlidingSync Lifecycle 错误回调（由 facade 设置，委托给 ConnectionManager.handleSyncLifecycleError） */
type SyncLifecycleErrorHandler = (err: Error) => void

/** SlidingSync Lifecycle 成功回调（由 facade 设置，委托给 ConnectionManager.resetSyncErrorCount） */
type SyncLifecycleResetHandler = () => void

/** 事件解密回调（由 facade 设置，委托给 CryptoStateTracker） */
type EventDecryptedHandler = (event: MatrixEvent, err?: Error) => void

export class MatrixEventRouter {
  private readonly eventListeners: Map<string, Set<(...args: unknown[]) => void>> = new Map()
  private readonly searchBatcher = new SearchEventBatcher()
  private readonly roomListeners: Map<string, { room: Room; handlers: Map<string, (...args: unknown[]) => void> }> =
    new Map()
  private observedClient: MatrixClient | null = null

  private syncStateHandler: SyncStateHandler | null = null
  private lifecycleErrorHandler: SyncLifecycleErrorHandler | null = null
  private lifecycleResetHandler: SyncLifecycleResetHandler | null = null
  private eventDecryptedHandler: EventDecryptedHandler | null = null

  // ---- SDK 事件监听器（箭头函数绑定 this）-----------------------------------------

  private readonly syncListener = (state: unknown, prevState?: unknown, data?: unknown) => {
    this.emit('sync', { state, prevState, data })
    this.syncStateHandler?.(state as string, prevState as string | undefined, data)
  }

  private readonly roomListener = (room: Room) => {
    this.emit('room', room)

    const homeserverUrl = this.observedClient?.getHomeserverUrl() || ''

    const updateRoom = () => {
      const avatarUrl = room.getAvatarUrl(homeserverUrl, 48, 48, 'crop') || undefined
      void matrixWorkerHost
        .upsertSearchRooms([
          {
            roomId: room.roomId,
            name: room.name,
            memberCount: room.getJoinedMemberCount(),
            ...(avatarUrl !== undefined ? { avatarUrl } : {})
          }
        ])
        .catch(() => {
          // Worker 转发失败不输出日志，避免刷屏
        })
    }

    updateRoom()

    const roomAny = room as {
      on: (event: string, handler: (...args: unknown[]) => void) => void
      off: (event: string, handler: (...args: unknown[]) => void) => void
      setMaxListeners?: (n: number) => void
      getLiveState?: () => {
        setMaxListeners?: (n: number) => void
      }
    }
    if (typeof roomAny.on === 'function') {
      // 针对具体 Room/RoomState 实例设置监听器上限，避免全局副作用。
      // SDK 的 RoomState 继承自 EventEmitter，默认 maxListeners=10。
      // 多房间场景下 RoomState.members 监听器会超过 10（实测 50 个房间时达 51），
      // 触发内存泄漏警告。实例级设置仅影响当前对象，不污染全局。
      roomAny.setMaxListeners?.(30)
      roomAny.getLiveState?.().setMaxListeners?.(30)

      const roomNameHandler: (...args: unknown[]) => void = () => updateRoom()
      const roomStateEventsHandler: (...args: unknown[]) => void = (event: unknown) => {
        const matrixEvent = event as MatrixEvent
        const type = matrixEvent.getType()
        if (type === 'm.room.avatar' || type === 'm.room.name' || type === 'm.room.member') {
          updateRoom()
        }
      }

      roomAny.on('Room.name', roomNameHandler)
      roomAny.on('RoomState.events', roomStateEventsHandler)

      this.roomListeners.set(room.roomId, {
        room,
        handlers: new Map([
          ['Room.name', roomNameHandler],
          ['RoomState.events', roomStateEventsHandler]
        ])
      })
    }
  }

  private readonly roomTimelineListener = (event: MatrixEvent, room: Room | undefined) => {
    // K-73：初始同步与实时时间线都可能带有比摘要更新的群名/主题，需回写 RoomState
    if (room) {
      reconcileRoomMetadataState(room, event)
    }
    this.emit('timeline', { event, room })

    if (event.getType() === 'm.room.message' && event.getContent().msgtype === 'm.text') {
      const searchEventDoc: SearchEventDoc = {
        eventId: event.getId()!,
        roomId: event.getRoomId()!,
        sender: event.getSender()!,
        timestamp: event.getTs(),
        msgtype: 'm.text',
        body: event.getContent().body as string
      }
      this.queueSearchEvent(searchEventDoc)
    }
  }

  private readonly redactionListener = (...args: unknown[]) => {
    const event = args[0] as MatrixEvent
    const redactedEventId = event.getAssociatedId()
    if (redactedEventId) {
      void matrixWorkerHost.redactSearchEvent(redactedEventId).catch(() => {
        // Worker 转发失败不输出日志，避免刷屏
      })
    }
  }

  private readonly eventDecryptedListener = (event: MatrixEvent, err?: Error) => {
    const roomId = event.getRoomId()
    const room = roomId ? this.observedClient?.getRoom(roomId) : undefined
    if (!err) {
      this.indexDecryptedEvent(event)
    }
    this.eventDecryptedHandler?.(event, err)
    this.emit('eventDecrypted', { event, err, room })
  }

  /**
   * 解密成功后将明文写入搜索索引（K-71）。
   *
   * 加密事件在时间线里以 `m.room.encrypted` 占位到达，不会进入 roomTimelineListener
   * 的索引分支；解密完成后 SDK 已把事件类型/内容替换为明文，此时补写一条明文文档。
   * 解密失败事件不写，避免把密文或占位文案污染索引。
   */
  private indexDecryptedEvent(event: MatrixEvent): void {
    const content = event.getContent()
    const isDecryptionFailure =
      (typeof event.isDecryptionFailure === 'function' && event.isDecryptionFailure() === true) ||
      content?.msgtype === 'm.bad.encrypted'
    if (isDecryptionFailure) {
      return
    }
    if (event.getType() !== 'm.room.message' || content?.msgtype !== 'm.text') {
      return
    }
    const body = typeof content.body === 'string' ? content.body : ''
    const eventId = event.getId()
    const roomId = event.getRoomId()
    const sender = event.getSender()
    if (!body.trim() || !eventId || !roomId || !sender) {
      return
    }
    this.queueSearchEvent({
      eventId,
      roomId,
      sender,
      timestamp: event.getTs(),
      msgtype: 'm.text',
      body
    })
  }

  private readonly typingListener = (...args: unknown[]) => {
    const room = args[1] as Room | undefined
    if (room) {
      useMitt.emit(MittEnum.ROOM_TYPING_CHANGED, { roomId: room.roomId })
    }
  }

  private readonly receiptListener = (...args: unknown[]) => {
    const event = args[0] as MatrixEvent | undefined
    const room = args[1] as Room | undefined
    if (!room) return
    useMitt.emit(MittEnum.ROOM_RECEIPT_CHANGED, { roomId: room.roomId })
    this.emitBurnReadFromReceipts(event, room)
  }

  /**
   * 把「对端对本人焚毁消息的 m.read 回执」翻译成 BURN_MESSAGE_READ。
   *
   * 服务端 burn sweep 只把待焚毁行标记 processed，既不 redact 房间事件、也不广播任何事件，
   * 因此接收方阅读后补发的 m.read 回执（经 Sliding Sync receipts 扩展广播）是发送端
   * 跨端阅读信号的主通道；发送端据此启动倒计时，最终本地焚毁，形成双端闭环。
   *
   * 接收方关闭「发送已读回执」时不会有该回执，此时改由 toDeviceBurnListener 兜底。
   */
  private emitBurnReadFromReceipts(event: MatrixEvent | undefined, room: Room): void {
    const content = event?.getContent() as Record<string, { 'm.read'?: Record<string, { ts?: number }> }> | undefined
    if (!content) return
    const selfUserId = this.observedClient?.getUserId()
    if (!selfUserId) return

    for (const [eventId, byType] of Object.entries(content)) {
      const readMap = byType?.['m.read']
      if (!readMap) continue
      const peerRead = Object.keys(readMap).some((userId) => userId !== selfUserId)
      if (!peerRead) continue
      this.emitBurnReadIfOwned(room, eventId)
    }
  }

  /**
   * 接收方关闭已读回执时的兜底通道：`com.tjg.burn_read` to-device 定向信号。
   *
   * 该事件只投递给原消息发送者的设备，不含房间广播，因此不会向其他成员泄露阅读状态。
   */
  private readonly toDeviceBurnListener = (...args: unknown[]) => {
    const event = args[0] as MatrixEvent | undefined
    if (!event || event.getType() !== BURN_READ_TO_DEVICE_EVENT) return

    const selfUserId = this.observedClient?.getUserId()
    if (!selfUserId) return
    // 自己发出的信号直接忽略，避免自触发
    if (event.getSender() === selfUserId) return

    const content = event.getContent() as Partial<BurnReadToDeviceContent> | undefined
    const roomId = content?.room_id
    const eventId = content?.event_id
    if (!roomId || !eventId) return

    const room = this.observedClient?.getRoom(roomId)
    if (!room) return
    this.emitBurnReadIfOwned(room, eventId)
  }

  /**
   * 若 `eventId` 指向本人发送的焚毁消息，则发出 BURN_MESSAGE_READ。
   *
   * 四项校验（防止伪造信号烧毁任意消息）：事件存在、发送者是本人、内容带
   * `m.burn_after_read`；调用方负责校验信号来源不是本人。
   */
  private emitBurnReadIfOwned(room: Room, eventId: string): void {
    const selfUserId = this.observedClient?.getUserId()
    if (!selfUserId) return

    const target = room.findEventById(eventId)
    if (!target) return
    if (target.getSender() !== selfUserId) return
    if (!target.getContent()?.['m.burn_after_read']) return

    useMitt.emit(MittEnum.BURN_MESSAGE_READ, { eventId, readAt: Date.now() })
  }

  private readonly syncLifecycleListener = (state: SlidingSyncState, _resp: unknown, err?: Error): void => {
    if (state === SlidingSyncState.RequestFinished && err) {
      this.lifecycleErrorHandler?.(err)
      this.emit('sync-request-error', err)
    } else if (state === SlidingSyncState.Complete) {
      this.lifecycleResetHandler?.()
    }
  }

  // ---- 公开接口 ----------------------------------------------------------------

  /**
   * 设置同步状态处理器（由 facade 在 startClient 时设置）
   *
   * 处理器内部委托给 ConnectionManager.mapSyncState + updateConnectionState + syncManager.markReady
   */
  setSyncStateHandler(handler: SyncStateHandler): void {
    this.syncStateHandler = handler
  }

  /** 设置同步生命周期错误处理器
   */
  setLifecycleErrorHandler(handler: SyncLifecycleErrorHandler): void {
    this.lifecycleErrorHandler = handler
  }

  /** 设置同步生命周期重置处理器
   */
  setLifecycleResetHandler(handler: SyncLifecycleResetHandler): void {
    this.lifecycleResetHandler = handler
  }

  /** 设置事件解密处理器
   */
  setEventDecryptedHandler(handler: EventDecryptedHandler): void {
    this.eventDecryptedHandler = handler
  }

  /**
   * 注册所有 SDK 事件监听器
   *
   * 隐藏的复杂实现：
   * - 8 个 client.on() 注册（sync/room/room_timeline/redaction/decrypted/typing/receipt/to_device）
   * - SlidingSync Lifecycle 订阅（通过 syncManager 封装）
   * - 防重复注册（observedClient 去重）
   * - 旧 client 自动 detach
   */
  setup(client: MatrixClient, syncManager: MatrixSyncManager): void {
    if (this.observedClient === client) {
      return
    }

    if (this.observedClient) {
      this.detach(this.observedClient, syncManager)
    }

    // client EventEmitter 监听器累积超过默认上限 10（8 个本路由 + VoIP/Push/Presence/SpecialFriend 等），
    // 提升实例级 maxListeners 至 50 以避免 MaxListenersExceededWarning。
    const clientAny = client as { setMaxListeners?: (n: number) => void }
    clientAny.setMaxListeners?.(50)

    client.on(ClientEvent.Sync, this.syncListener)
    client.on(ClientEvent.Room, this.roomListener)
    client.on(RoomEvent.Timeline, this.roomTimelineListener)
    client.on(RoomEvent.Redaction, this.redactionListener)
    client.on(MatrixEventEvent.Decrypted, this.eventDecryptedListener)
    client.on(RoomMemberEvent.Typing, this.typingListener)
    client.on(RoomEvent.Receipt, this.receiptListener)
    client.on(ClientEvent.ToDeviceEvent, this.toDeviceBurnListener)

    // 订阅 SlidingSync Lifecycle 事件，补全 SDK 瞬时错误感知 seam。
    this.syncManager_onLifecycleEvent(syncManager, this.syncLifecycleListener)

    this.observedClient = client
  }

  /**
   * 注销所有 SDK 事件监听器
   *
   * 隐藏的复杂实现：
   * - 8 个 client.off() 注销
   * - SlidingSync Lifecycle 取消订阅
   * - Room 级监听器批量清理
   */
  detach(client: MatrixClient, syncManager: MatrixSyncManager): void {
    client.off(ClientEvent.Sync, this.syncListener)
    client.off(ClientEvent.Room, this.roomListener)
    client.off(RoomEvent.Timeline, this.roomTimelineListener)
    client.off(RoomEvent.Redaction, this.redactionListener)
    client.off(MatrixEventEvent.Decrypted, this.eventDecryptedListener)
    client.off(RoomMemberEvent.Typing, this.typingListener)
    client.off(RoomEvent.Receipt, this.receiptListener)
    client.off(ClientEvent.ToDeviceEvent, this.toDeviceBurnListener)

    this.syncManager_offLifecycleEvent(syncManager, this.syncLifecycleListener)
    // 收尾路径：写一次成功则保留索引，失败不再回队重试（router 正在脱离当前 client）
    this.flushSearchEvents(true)
    this.detachRoomListeners()
    this.observedClient = null
  }

  private queueSearchEvent(doc: SearchEventDoc): void {
    this.searchBatcher.queue(doc)
  }

  private flushSearchEvents(discardOnFailure = false): void {
    this.searchBatcher.flush(discardOnFailure)
  }

  /** 分离房间事件监听器
   */
  detachRoomListeners(): void {
    for (const [, entry] of this.roomListeners) {
      const roomAny = entry.room as {
        off: (event: string, handler: (...args: unknown[]) => void) => void
      }
      if (typeof roomAny.off === 'function') {
        for (const [event, handler] of entry.handlers) {
          roomAny.off(event, handler)
        }
      }
    }
    this.roomListeners.clear()
  }

  // ---- 外部事件系统（on/off/emit）-----------------------------------------------

  /** 订阅事件 */
  on(event: string, callback: (...args: unknown[]) => void): void {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, new Set())
    }
    this.eventListeners.get(event)!.add(callback)
  }

  /** 取消订阅事件 */
  off(event: string, callback: (...args: unknown[]) => void): void {
    const listeners = this.eventListeners.get(event)
    if (listeners) {
      listeners.delete(callback)
    }
  }

  /** 触发指定事件
   */
  emit(event: string, ...data: unknown[]): void {
    const listeners = this.eventListeners.get(event)
    if (listeners) {
      listeners.forEach((callback) => callback(...data))
    }
  }

  /** 清除所有外部监听器
   */
  clearExternalListeners(): void {
    this.eventListeners.clear()
  }

  /** 获取当前观察的客户端实例
   */
  getObservedClient(): MatrixClient | null {
    return this.observedClient
  }

  // ---- 内部辅助方法 ------------------------------------------------------------

  /**
   * 封装 syncManager.onLifecycleEvent 调用，便于测试 mock
   * SlidingSyncState.RequestFinished + err → lifecycleErrorHandler
   */
  private syncManager_onLifecycleEvent(
    syncManager: MatrixSyncManager,
    handler: (state: SlidingSyncState, resp: unknown, err?: Error) => void
  ): void {
    syncManager.onLifecycleEvent(handler)
  }

  /** 封装 syncManager.offLifecycleEvent 调用，便于测试 mock */
  private syncManager_offLifecycleEvent(
    syncManager: MatrixSyncManager,
    handler: (state: SlidingSyncState, resp: unknown, err?: Error) => void
  ): void {
    syncManager.offLifecycleEvent(handler)
  }
}
