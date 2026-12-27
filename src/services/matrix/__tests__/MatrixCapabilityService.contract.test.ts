import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { matrixClientService } from '../MatrixClientService'

vi.mock('@tauri-apps/plugin-log', () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn()
}))

vi.mock('../crypto/MatrixEncryptionContextService', () => ({
  matrixEncryptionContextService: {
    getCurrentSessionContext: () => ({ isCryptoEnabled: false })
  }
}))

import { useCapabilityStore } from '@/stores/domains/chat/capability'
import {
  DEFAULT_CAPABILITY_TTL_MS,
  matrixCapabilityService,
  registerAdminApiAvailabilityResolver,
  registerCapabilityStoreResolver,
  resolveCapabilityTtlMs
} from '../MatrixCapabilityService'

/**
 * 能力状态机契约（/capabilities fixture 隔离在 SDK 快照边界）：
 * - 状态流转 idle → loading → ready，失败落 error 而不是空快照 ready
 * - TTL 默认 5 分钟，可由 VITE_CAPABILITY_TTL_MS 覆盖；过期落 stale
 * - 并发刷新仍由 SingleFlight 合并成一次探测
 */
describe('MatrixCapabilityService 能力状态机契约', () => {
  const snapshotMock = vi.fn()
  /** /capabilities 快照夹具（开启好友列表实验特性） */
  const friendsCapabilitySnapshot = { unstableFeatures: { 'io.hula.friends': true } }

  beforeEach(() => {
    setActivePinia(createPinia())
    registerCapabilityStoreResolver(() => useCapabilityStore())
    registerAdminApiAvailabilityResolver(null)
    vi.clearAllMocks()
    snapshotMock.mockReset()
    vi.spyOn(matrixClientService, 'getClient').mockReturnValue({
      getHomeserverUrl: () => 'https://matrix.test',
      getServerCapabilitiesManager: () => ({ getCapabilitySnapshot: snapshotMock })
    } as never)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('初始状态为 idle 且尚无 lastLoadedAt', () => {
    const store = useCapabilityStore()

    expect(store.status).toBe('idle')
    expect(store.lastLoadedAt).toBeNull()
  })

  it('refresh 进行中为 loading，成功后为 ready 并记录 lastLoadedAt', async () => {
    let resolveSnapshot!: (value: unknown) => void
    snapshotMock.mockReturnValue(
      new Promise((resolve) => {
        resolveSnapshot = resolve
      })
    )
    const store = useCapabilityStore()

    const pending = store.refresh()
    expect(store.status).toBe('loading')

    resolveSnapshot({ unstableFeatures: { 'io.hula.friends': true } })
    await pending

    expect(store.status).toBe('ready')
    expect(typeof store.lastLoadedAt).toBe('number')
    expect(matrixCapabilityService.canUseFriendList()).toBe(true)
  })

  it('探测失败时落 error，不写入空快照伪装 ready', async () => {
    snapshotMock.mockRejectedValue(new Error('network down'))
    const store = useCapabilityStore()

    await store.refresh()

    expect(store.status).toBe('error')
    expect(store.lastLoadedAt).toBeNull()
    expect(store.unstableFeatures).toEqual({})
    expect(store.capabilities).toEqual({})
    expect(matrixCapabilityService.getCapabilityStatus('friend-list')).toBe('unknown')
  })

  it('失败后再次 refresh 可恢复 ready', async () => {
    snapshotMock.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(friendsCapabilitySnapshot)
    const store = useCapabilityStore()

    await store.refresh()
    expect(store.status).toBe('error')

    await store.refresh()
    expect(store.status).toBe('ready')
    expect(matrixCapabilityService.canUseFriendList()).toBe(true)
  })

  it('TTL 过期后 status=stale，随后非强制 refresh 会重新探测', async () => {
    vi.useFakeTimers()
    snapshotMock.mockResolvedValue({ unstableFeatures: { 'io.hula.friends': true } })
    const store = useCapabilityStore()

    await store.refresh()
    expect(store.status).toBe('ready')
    expect(snapshotMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(DEFAULT_CAPABILITY_TTL_MS)
    expect(store.status).toBe('stale')

    await store.refresh()
    expect(snapshotMock).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('ready')
  })

  it('TTL 内非强制 refresh 复用快照，force=true 才重新探测', async () => {
    snapshotMock.mockResolvedValue({ unstableFeatures: {} })
    const store = useCapabilityStore()

    await store.refresh()
    await store.refresh()
    expect(snapshotMock).toHaveBeenCalledTimes(1)

    await store.refresh(true)
    expect(snapshotMock).toHaveBeenCalledTimes(2)
  })

  it('VITE_CAPABILITY_TTL_MS 可覆盖默认 TTL', async () => {
    vi.useFakeTimers()
    vi.stubEnv('VITE_CAPABILITY_TTL_MS', '1000')

    expect(resolveCapabilityTtlMs()).toBe(1000)

    snapshotMock.mockResolvedValue({ unstableFeatures: {} })
    const store = useCapabilityStore()

    await store.refresh()
    vi.advanceTimersByTime(999)
    expect(store.status).toBe('ready')

    vi.advanceTimersByTime(1)
    expect(store.status).toBe('stale')
  })

  it('并发 refresh 保留 SingleFlight：仅探测一次且最终为 ready', async () => {
    let resolveSnapshot!: (value: unknown) => void
    snapshotMock.mockReturnValue(
      new Promise((resolve) => {
        resolveSnapshot = resolve
      })
    )
    const store = useCapabilityStore()

    const p1 = store.refresh(true)
    const p2 = store.refresh(true)
    const p3 = store.refresh(true)

    resolveSnapshot({ unstableFeatures: { 'io.hula.friends': true } })
    await Promise.all([p1, p2, p3])

    expect(snapshotMock).toHaveBeenCalledTimes(1)
    expect(store.status).toBe('ready')
    expect(matrixCapabilityService.canUseFriendList()).toBe(true)
  })

  it('matrixCapabilityService.refreshCapabilities 经由 store 状态机写入 ready', async () => {
    snapshotMock.mockResolvedValue({ unstableFeatures: { 'io.hula.friends': true } })
    const store = useCapabilityStore()

    await matrixCapabilityService.refreshCapabilities()

    expect(store.status).toBe('ready')
    expect(matrixCapabilityService.canUseFriendList()).toBe(true)
  })
})
