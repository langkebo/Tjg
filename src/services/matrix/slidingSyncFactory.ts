import { resolveMatrixRuntimeHomeserverUrl } from '@/services/backend'
import type { MatrixClient, MSC3575Filter, SlidingSync } from '@/services/matrix/sdk'
import { createLogger } from '@/utils/Logger'
import type { MatrixClientConfig } from './MatrixClientService'
import { detectNetworkType, type NetworkType, SLIDING_SYNC_PRESETS } from './slidingSyncConfig'
import { createProfileUpdatesExtension } from './sync/profileUpdatesExtension'

const logger = createLogger('SyncManager')

export interface SlidingSyncBuildResult {
  slidingSync: SlidingSync
  networkType: NetworkType
  roomRangeEnd: number
  timelineLimit: number
  pollTimeout: number
  runtimeHomeserverUrl: string
}

/** 按网络档位构造 SlidingSync 实例（列表、过滤器、扩展与运行时 homeserver）。 */
export async function buildSlidingSync(
  client: MatrixClient,
  config: MatrixClientConfig
): Promise<SlidingSyncBuildResult> {
  const networkType = detectNetworkType()
  const preset = SLIDING_SYNC_PRESETS[networkType]

  const ss = config.slidingSync ?? {}
  const roomRangeEnd = ss.roomRangeEnd ?? preset.roomRangeEnd
  const timelineLimit = ss.timelineLimit ?? preset.timelineLimit
  const pollTimeout = ss.pollTimeout ?? preset.pollTimeout

  const requiredState: Array<[string, string]> = [
    ['m.room.name', ''],
    ['m.room.topic', ''],
    ['m.room.avatar', ''],
    ['m.room.encryption', ''],
    ['m.room.create', ''],
    ['m.room.power_levels', ''],
    ['m.room.member', '*'],
    // 私密房间标记（K-49）：不拉取该状态会导致私密房漏进普通会话列表与搜索
    ['com.hula.privacy', '']
  ]

  const lists = new Map()
  lists.set('default', {
    ranges: [[0, roomRangeEnd]],
    sort: ['by_recency'],
    timeline_limit: timelineLimit,
    required_state: requiredState
  })

  // §9.2 多列表订阅：空间/DM 列表，使用最小 timeline_limit 减少首屏负载
  // spec §5 P3-3：已移除 friends 列表（好友数据走 SDK FriendManager → REST /friends）
  const extensionListFilters: { [listName: string]: MSC3575Filter } = {
    spaces: { room_types: ['m.space'] },
    dms: { is_dm: true }
  }
  for (const [name, filters] of Object.entries(extensionListFilters)) {
    lists.set(name, {
      ranges: [[0, roomRangeEnd]],
      sort: ['by_recency'],
      timeline_limit: 1,
      required_state: [['m.room.name', '']],
      filters
    })
  }

  // 使用 runtime-resolved homeserver URL，确保 dev 环境下走 Vite proxy
  // 避免 SlidingSync 直接请求 https://matrix.test 导致 net::ERR_ABORTED
  const runtimeHomeserverUrl = resolveMatrixRuntimeHomeserverUrl(config.homeserverUrl)

  const { SlidingSync } = await import('./sdk')
  const slidingSync = new SlidingSync(
    runtimeHomeserverUrl,
    lists,
    { timeline_limit: timelineLimit, required_state: requiredState },
    client,
    pollTimeout
  )

  // R-11 / MSC4204：请求并消费 profile_updates 扩展，服务端资料变更可增量推送
  slidingSync.registerExtension(createProfileUpdatesExtension())

  logger.debug('Sliding Sync instance built', { networkType })
  return { slidingSync, networkType, roomRangeEnd, timelineLimit, pollTimeout, runtimeHomeserverUrl }
}
