import type { MatrixClient, MatrixEvent } from '@/services/matrix/sdk'
import { createLogger } from '@/utils/Logger'
import { reconcileRoomMetadataFromTimeline, reconcileRoomMetadataState } from './room/reconcileRoomMetadataState'
import { SlidingSyncState } from './sdkRuntimeConstants'
import { normalizeSlidingSyncReceiptsExtension, normalizeSlidingSyncTypingExtension } from './slidingSyncConfig'

const logger = createLogger('SyncManager')

export interface SyncLifecycleDeps {
  client: MatrixClient
  roomMetadataSnapshots: Map<string, Map<string, MatrixEvent>>
  consumeAwaitingInitialSync: () => boolean
  persistPos: (pos: string) => void
  clearPersistedPos: () => void
}

/** 创建 SlidingSync Lifecycle 监听器：收尾归一化、pos 持久化/清理、K-73 房间元数据校正。 */
export function createSyncLifecycleListener(deps: SyncLifecycleDeps) {
  const { client, roomMetadataSnapshots, consumeAwaitingInitialSync, persistPos, clearPersistedPos } = deps
  return (state: SlidingSyncState, resp: unknown, err?: Error): void => {
    if (state === SlidingSyncState.Complete) {
      // SDK 广播 Complete 之后才 await onPostExtensionsResponse，这里同步改写在 SDK 消费之前
      normalizeSlidingSyncReceiptsExtension(resp)
      normalizeSlidingSyncTypingExtension(resp)
      // K-73：synapse-rust 摘要 name 陈旧且每次增量仍会下发，SDK ensureNameEvent 会覆盖
      // required_state 中最新群名；在同步完成点按原始 required_state 快照与时间线兜底校正 RoomState。
      if (typeof client.getRooms === 'function') {
        for (const room of client.getRooms()) {
          let changed = false
          const snapshot = roomMetadataSnapshots.get(room.roomId)
          if (snapshot) {
            for (const event of snapshot.values()) {
              if (reconcileRoomMetadataState(room, event)) changed = true
            }
          }
          if (reconcileRoomMetadataFromTimeline(room)) changed = true
          if (changed) {
            room.recalculate?.()
          }
        }
      }
      if (consumeAwaitingInitialSync()) {
        const rooms = (resp as { rooms?: Record<string, unknown> } | null)?.rooms
        const responseRoomCount = rooms && typeof rooms === 'object' ? Object.keys(rooms).length : 0
        const clientWithRooms = client as { getRooms?: () => unknown[] }
        const storeEmpty = typeof clientWithRooms.getRooms === 'function' && clientWithRooms.getRooms().length === 0
        // K-82：首次安装偶发全量同步返回 0 个房间，若同时持久化了该 pos，
        // 后续启动会走增量同步并一直拿不到历史房间。跳过持久化，让下次启动自动全量恢复。
        if (responseRoomCount === 0 && storeEmpty) {
          clearPersistedPos()
          logger.warn(
            'K-82: initial Sliding Sync returned 0 rooms; skip persisting pos so next start retries a full sync'
          )
          return
        }
      }
      if (resp && typeof resp === 'object' && 'pos' in resp) {
        const pos = (resp as { pos: string }).pos
        if (pos) {
          persistPos(pos)
        }
      }
    } else if (state === SlidingSyncState.RequestFinished && err) {
      // 400 错误表示 pos 已过期（session expiry），清除持久化 pos
      // 避免下次重启时重用过期 pos 导致再次 400
      const httpStatus = (err as { httpStatus?: number }).httpStatus
      if (httpStatus === 400) {
        clearPersistedPos()
        logger.info('SlidingSync pos cleared due to 400 error (session expiry)')
      }
    }
  }
}
