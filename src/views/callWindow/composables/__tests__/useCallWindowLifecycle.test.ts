import { describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { startOutgoingCallOnMounted, watchCallWindowTermination } from '../useCallWindowLifecycle'

describe('startOutgoingCallOnMounted', () => {
  const createDeps = () => ({
    checkPermissions: vi.fn().mockResolvedValue({ audio: true }),
    checkAvailability: vi.fn().mockResolvedValue(undefined),
    startCall: vi.fn().mockResolvedValue(true),
    closeWindow: vi.fn().mockResolvedValue(undefined),
    logger: { warn: vi.fn() }
  })

  it('麦克风权限缺失时不发起通话并关闭窗口', async () => {
    const deps = createDeps()
    deps.checkPermissions.mockResolvedValue({ audio: false })

    const started = await startOutgoingCallOnMounted('!room:example.com', true, deps)

    expect(started).toBe(false)
    expect(deps.startCall).not.toHaveBeenCalled()
    expect(deps.closeWindow).toHaveBeenCalledTimes(1)
  })

  it('startCall 返回 false 时关闭窗口', async () => {
    const deps = createDeps()
    deps.startCall.mockResolvedValue(false)

    const started = await startOutgoingCallOnMounted('!room:example.com', true, deps)

    expect(started).toBe(false)
    expect(deps.closeWindow).toHaveBeenCalledTimes(1)
  })

  it('发起成功时保持窗口打开', async () => {
    const deps = createDeps()

    const started = await startOutgoingCallOnMounted('!room:example.com', false, deps)

    expect(started).toBe(true)
    expect(deps.startCall).toHaveBeenCalledWith('!room:example.com', { audio: true, video: false })
    expect(deps.closeWindow).not.toHaveBeenCalled()
  })
})

describe('watchCallWindowTermination', () => {
  it('通话进入 ended 或 error 时自动关闭窗口', async () => {
    const state = ref<string | null>('ringing')
    const closeWindow = vi.fn().mockResolvedValue(undefined)
    const stop = watchCallWindowTermination(state, closeWindow)

    state.value = 'connected'
    await nextTick()
    expect(closeWindow).not.toHaveBeenCalled()

    state.value = 'ended'
    await nextTick()
    expect(closeWindow).toHaveBeenCalledTimes(1)

    state.value = 'error'
    await nextTick()
    expect(closeWindow).toHaveBeenCalledTimes(2)
    stop()
  })
})
