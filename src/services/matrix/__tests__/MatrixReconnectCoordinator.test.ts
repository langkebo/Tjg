import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MatrixConnectionManager } from '../MatrixConnectionManager'
import type { MatrixCryptoStateTracker } from '../MatrixCryptoStateTracker'
import type { MatrixEventRouter } from '../MatrixEventRouter'
import { MatrixReconnectCoordinator } from '../MatrixReconnectCoordinator'
import type { MatrixSyncManager } from '../MatrixSyncManager'
import { ClientEvent } from '../sdkRuntimeConstants'

vi.mock('@tauri-apps/plugin-log', () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
vi.mock('@/utils/backoff', () => ({ computeBackoffDelay: () => 0, sleep: () => Promise.resolve() }))

function makeClient(initialSyncComplete: boolean) {
  let syncComplete = initialSyncComplete
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const callEventHandler = { start: vi.fn(), stop: vi.fn() }
  const groupCallEventHandler = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn() }
  const client = {
    callEventHandler: callEventHandler as unknown,
    groupCallEventHandler: groupCallEventHandler as unknown,
    isSlidingSyncSupported: vi.fn().mockResolvedValue(false),
    isInitialSyncComplete: vi.fn(() => syncComplete),
    stopClient: vi.fn(() => {
      // 复刻 SDK stopClientLifecycleServices：先停再清空引用
      callEventHandler.stop()
      groupCallEventHandler.stop()
      client.callEventHandler = undefined
      client.groupCallEventHandler = undefined
    }),
    startClient: vi.fn().mockResolvedValue(undefined),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event)!.add(handler)
    }),
    off: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(handler)
    })
  }
  return {
    client,
    callEventHandler,
    groupCallEventHandler,
    setSyncComplete: (value: boolean) => {
      syncComplete = value
    },
    emitSync: () => {
      for (const handler of [...(listeners.get(ClientEvent.Sync) ?? [])]) handler('SYNCING')
    }
  }
}

function makeCoordinator(client: ReturnType<typeof makeClient>['client']) {
  const connectionManager = {
    getClient: vi.fn(() => client),
    getConfig: vi.fn(() => ({ accessToken: 'token' })),
    updateConnectionState: vi.fn(),
    mapSyncState: vi.fn(() => ({}))
  }
  const eventRouter = { detach: vi.fn(), setup: vi.fn(), setSyncStateHandler: vi.fn() }
  const syncManager = {
    stop: vi.fn(),
    get: vi.fn(),
    resetReady: vi.fn(),
    markReady: vi.fn(),
    create: vi.fn()
  }
  const cryptoTracker = {
    releaseStoppedCryptoBinding: vi.fn(),
    resetState: vi.fn(),
    ensureCrypto: vi.fn().mockResolvedValue(undefined)
  }
  const coordinator = new MatrixReconnectCoordinator({
    connectionManager: connectionManager as unknown as MatrixConnectionManager,
    eventRouter: eventRouter as unknown as MatrixEventRouter,
    syncManager: syncManager as unknown as MatrixSyncManager,
    cryptoTracker: cryptoTracker as unknown as MatrixCryptoStateTracker
  })
  return { coordinator, connectionManager }
}

describe('MatrixReconnectCoordinator VoIP 生命周期恢复（QA-007）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('stopClient 清空 callEventHandler 后，重连需恢复引用并重新 start', async () => {
    const fake = makeClient(true)
    const { coordinator } = makeCoordinator(fake.client)

    await coordinator.reconnectForCryptoReady()

    expect(fake.client.stopClient).toHaveBeenCalledTimes(1)
    expect(fake.client.callEventHandler).toBe(fake.callEventHandler)
    expect(fake.client.groupCallEventHandler).toBe(fake.groupCallEventHandler)
    // 引用恢复后必须重新注册同步/时间线/设备事件监听，否则来电收不到
    expect(fake.callEventHandler.start).toHaveBeenCalledTimes(1)
    expect(fake.groupCallEventHandler.start).toHaveBeenCalledTimes(1)
  })

  it('stopClient 后立即恢复引用，不等 startClient 完成（重连窗口内也可发起通话）', async () => {
    const fake = makeClient(true)
    const holder: { release?: () => void } = {}
    fake.client.startClient = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          holder.release = resolve
        })
    )
    const { coordinator } = makeCoordinator(fake.client)

    const task = coordinator.reconnectForCryptoReady()
    for (let i = 0; i < 6; i += 1) await Promise.resolve()

    expect(fake.client.stopClient).toHaveBeenCalledTimes(1)
    expect(fake.client.startClient).toHaveBeenCalledTimes(1)
    // startClient 仍挂起时引用已恢复，事件处理器尚未 start
    expect(fake.client.callEventHandler).toBe(fake.callEventHandler)
    expect(fake.client.groupCallEventHandler).toBe(fake.groupCallEventHandler)
    expect(fake.callEventHandler.start).not.toHaveBeenCalled()

    holder.release?.()
    await task
    expect(fake.callEventHandler.start).toHaveBeenCalledTimes(1)
  })

  it('初始同步尚未完成时，等 Sync 完成后再启动通话事件处理器且只启动一次', async () => {
    const fake = makeClient(false)
    const { coordinator } = makeCoordinator(fake.client)

    await coordinator.reconnectForCryptoReady()

    expect(fake.client.callEventHandler).toBe(fake.callEventHandler)
    expect(fake.callEventHandler.start).not.toHaveBeenCalled()

    fake.emitSync()
    // 同步未完成：继续等待
    expect(fake.callEventHandler.start).not.toHaveBeenCalled()

    fake.setSyncComplete(true)
    fake.emitSync()
    expect(fake.callEventHandler.start).toHaveBeenCalledTimes(1)
    expect(fake.groupCallEventHandler.start).toHaveBeenCalledTimes(1)

    fake.emitSync()
    expect(fake.callEventHandler.start).toHaveBeenCalledTimes(1)
  })
})
