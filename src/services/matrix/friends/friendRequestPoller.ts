import { isErrorReason, isHttpStatusError, isMatrixErrcode } from '@/common/errors'
import { createLogger } from '@/utils/Logger'
import { synapseFriendExtensionService } from '../extensions/SynapseFriendExtensionService'
import { bumpFriendsGeneration } from './friendEvents'
import { type FriendSyncState, getFriendUserId, normalizeSynapseFriendRequest } from './friendUtils'

const logger = createLogger('MatrixFriendSync')
const POLL_INTERVAL_MS = 30_000
const POLL_MAX_INTERVAL_MS = 120_000

interface FriendRequestPollerOptions {
  getState: () => FriendSyncState
  setState: (state: FriendSyncState) => void
  isManagerReady: () => boolean
  refreshFromManager: () => Promise<void>
  emit: (event: string, data?: unknown) => void
  consumeSuppressNextPollEmit: () => boolean
}

type FriendLike = FriendSyncState['friends'][number] & {
  displayname?: string | null
  username?: string | null
}

/** 影响联系人展示的好友资料字段指纹；任一变化都要触发 sync 让 store 重建联系人。 */
function friendDisplayFingerprint(friend: FriendLike): string {
  return JSON.stringify([
    friend.display_name ?? friend.displayname ?? friend.username ?? null,
    friend.avatar_url ?? null,
    friend.note ?? null,
    friend.status ?? null,
    friend.dm_room_id ?? null
  ])
}

/** 好友请求定时轮询：429 自适应退避 + 检测新增入站/出站请求与好友列表变化。 */
export class FriendRequestPoller {
  private timer: ReturnType<typeof setTimeout> | null = null
  private intervalMs = POLL_INTERVAL_MS

  constructor(private readonly options: FriendRequestPollerOptions) {}

  /** 启动好友请求轮询（会先停止已有定时器）。 */
  start(): void {
    this.stop()
    this.scheduleNextPoll()
  }

  /** 停止好友请求轮询并清理定时器。 */
  stop(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private scheduleNextPoll(): void {
    this.timer = setTimeout(async () => {
      try {
        const wasRateLimited = await this.pollFriendRequests()
        if (wasRateLimited) {
          this.intervalMs = Math.min(this.intervalMs * 2, POLL_MAX_INTERVAL_MS)
          logger.info(`[MatrixFriend] 轮询间隔延长至 ${this.intervalMs / 1000}s（429 限流）`)
        } else {
          this.intervalMs = POLL_INTERVAL_MS
        }
      } catch (err) {
        logger.warn(`[MatrixFriend] 轮询好友请求失败: ${err}`)
      }
      this.scheduleNextPoll()
    }, this.intervalMs)
  }

  private async pollFriendRequests(): Promise<boolean> {
    const { getState, setState, isManagerReady, refreshFromManager, emit, consumeSuppressNextPollEmit } = this.options
    const prev = getState()
    const prevIncomingIds = new Set(prev.incomingRequests.map((r) => r.user_id))
    const prevOutgoingIds = new Set(prev.outgoingRequests.map((r) => r.user_id))
    const prevFriendIds = new Set(prev.friends.map((f) => getFriendUserId(f)).filter(Boolean))
    const prevFriendFingerprints = new Map(
      prev.friends
        .map((f) => [getFriendUserId(f), friendDisplayFingerprint(f as FriendLike)] as const)
        .filter(([id]) => Boolean(id))
    )

    let wasRateLimited = false

    if (isManagerReady()) {
      await refreshFromManager()
    } else {
      try {
        const pending = await synapseFriendExtensionService.getPendingRequests()
        const current = getState()
        setState({
          ...current,
          incomingRequests: (pending.incoming ?? []).map((r) => normalizeSynapseFriendRequest(r, 'incoming')),
          outgoingRequests: (pending.outgoing ?? []).map((r) => normalizeSynapseFriendRequest(r, 'outgoing'))
        })
      } catch (err) {
        wasRateLimited =
          isHttpStatusError(err, 429) || isMatrixErrcode(err, 'M_LIMIT_EXCEEDED') || isErrorReason(err, 'rate_limited')
        logger.warn(`[MatrixFriend] REST API 轮询好友请求失败: ${err}`)
        return wasRateLimited
      }
    }

    // 首次轮询（client 重置后）只更新状态不触发事件，避免将已有请求误识别为"新增"
    if (consumeSuppressNextPollEmit()) {
      return false
    }

    const state = getState()
    const newIncoming = state.incomingRequests.filter((r) => !prevIncomingIds.has(r.user_id))
    for (const request of newIncoming) {
      emit('requestReceived', request)
    }
    if (newIncoming.length > 0) {
      logger.info(`[MatrixFriend] 轮询发现 ${newIncoming.length} 个新好友请求`)
    }

    const newOutgoing = state.outgoingRequests.filter((r) => !prevOutgoingIds.has(r.user_id))

    // K-72：好友关系可能由对端发起删除/通过（服务端不推送事件），轮询需要对比好友列表变化。
    const currentFriendIds = new Set(state.friends.map((f) => getFriendUserId(f)).filter(Boolean))
    const removedFriendIds = [...prevFriendIds].filter((id) => !currentFriendIds.has(id))
    const addedFriendIds = [...currentFriendIds].filter((id) => !prevFriendIds.has(id))
    for (const userId of removedFriendIds) {
      emit('friendRemoved', userId)
      logger.info(`[MatrixFriend] 轮询同步：好友已移除 ${userId}`)
    }
    const profileChanged = state.friends.some((f) => {
      const userId = getFriendUserId(f)
      const previous = prevFriendFingerprints.get(userId)
      return previous !== undefined && previous !== friendDisplayFingerprint(f as FriendLike)
    })
    const friendsChanged = removedFriendIds.length > 0 || addedFriendIds.length > 0
    if (friendsChanged || profileChanged) {
      bumpFriendsGeneration()
    }
    if (profileChanged) {
      logger.info('[MatrixFriend] 轮询同步：好友资料已变化')
    }
    if (newIncoming.length > 0 || newOutgoing.length > 0 || friendsChanged || profileChanged) {
      emit('sync', state)
    }

    return wasRateLimited
  }
}
