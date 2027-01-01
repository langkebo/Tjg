import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick, ref } from 'vue'
import { CALL_RINGTONE_INCOMING_SRC, CALL_RINGTONE_OUTGOING_SRC, useCallRingtone } from '../useCallRingtone'

const audioInstances: FakeAudio[] = []

class FakeAudio {
  src: string
  loop = false
  volume = 1
  currentTime = 0
  paused = true
  play = vi.fn(async () => {
    this.paused = false
  })
  pause = vi.fn(() => {
    this.paused = true
  })
  constructor(src = '') {
    this.src = src
    audioInstances.push(this)
  }
}

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn()
  })
}))

const vibrateSpy = vi.fn(() => true)

const mountRingtone = (isRinging: () => boolean, options?: { src?: string; vibrate?: boolean }) =>
  mount(
    defineComponent({
      setup() {
        useCallRingtone(isRinging, options)
        return () => null
      }
    })
  )

describe('useCallRingtone', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vibrateSpy.mockClear()
    for (const audio of audioInstances) {
      audio.play.mockClear()
      audio.pause.mockClear()
    }
    Object.defineProperty(navigator, 'vibrate', { value: vibrateSpy, configurable: true, writable: true })
    vi.stubGlobal('Audio', FakeAudio)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('响铃时循环播放铃声并按间隔振动，结束后停止', async () => {
    const ringing = ref(true)
    const wrapper = mountRingtone(() => ringing.value)
    const audio = audioInstances[0]

    expect(audio).toBeTruthy()
    expect(audio.loop).toBe(true)
    expect(audio.play).toHaveBeenCalled()
    expect(vibrateSpy).toHaveBeenCalledWith(600)

    vi.advanceTimersByTime(2000)
    expect(vibrateSpy).toHaveBeenCalledTimes(2)

    ringing.value = false
    await nextTick()
    expect(audio.pause).toHaveBeenCalled()
    expect(audio.currentTime).toBe(0)
    expect(vibrateSpy).toHaveBeenLastCalledWith(0)
    // 结束后不再继续振动
    const vibrateCountAfterStop = vibrateSpy.mock.calls.length
    vi.advanceTimersByTime(4000)
    expect(vibrateSpy.mock.calls.length).toBe(vibrateCountAfterStop)
    wrapper.unmount()
  })

  it('多个持有方共享同一铃声，全部释放后才停止（避免双路叠响）', async () => {
    const first = ref(true)
    const second = ref(true)
    const wrapperA = mountRingtone(() => first.value)
    const wrapperB = mountRingtone(() => second.value)
    const audio = audioInstances[0]

    expect(audioInstances).toHaveLength(1)
    expect(audio.play).toHaveBeenCalledTimes(1)

    first.value = false
    await nextTick()
    expect(audio.pause).not.toHaveBeenCalled()

    second.value = false
    await nextTick()
    expect(audio.pause).toHaveBeenCalled()

    wrapperA.unmount()
    wrapperB.unmount()
  })

  it('去电使用拨号回铃音且不振动，结束后停止', async () => {
    const before = audioInstances.length
    const ringing = ref(true)
    const wrapper = mountRingtone(() => ringing.value, {
      src: CALL_RINGTONE_OUTGOING_SRC,
      vibrate: false
    })
    const audio = audioInstances.find((item) => item.src === CALL_RINGTONE_OUTGOING_SRC)
    const created = audioInstances.slice(before)

    expect(audio).toBeTruthy()
    expect(audio?.loop).toBe(true)
    expect(audio?.play).toHaveBeenCalled()
    expect(vibrateSpy).not.toHaveBeenCalled()
    // 去电不应误用来电铃声
    expect(created.every((item) => item.src === CALL_RINGTONE_OUTGOING_SRC)).toBe(true)

    ringing.value = false
    await nextTick()
    expect(audio?.pause).toHaveBeenCalled()
    expect(audio?.currentTime).toBe(0)
    // 去电全程不触发振动（结束时仅清振动状态，不会调用 600ms 振动）
    expect(vibrateSpy).not.toHaveBeenCalledWith(600)
    wrapper.unmount()
  })

  it('来电与去电同时响铃互不串源，各自释放后独立停止', async () => {
    const incoming = ref(true)
    const outgoing = ref(true)
    const wrapperIn = mountRingtone(() => incoming.value)
    const wrapperOut = mountRingtone(() => outgoing.value, {
      src: CALL_RINGTONE_OUTGOING_SRC,
      vibrate: false
    })
    const incomingAudio = audioInstances.find((item) => item.src === CALL_RINGTONE_INCOMING_SRC)
    const outgoingAudio = audioInstances.find((item) => item.src === CALL_RINGTONE_OUTGOING_SRC)
    expect(incomingAudio).toBeTruthy()
    expect(outgoingAudio).toBeTruthy()

    incoming.value = false
    await nextTick()
    expect(incomingAudio?.pause).toHaveBeenCalled()
    expect(outgoingAudio?.pause).not.toHaveBeenCalled()
    expect(vibrateSpy).toHaveBeenCalledWith(0)

    outgoing.value = false
    await nextTick()
    expect(outgoingAudio?.pause).toHaveBeenCalled()
    wrapperIn.unmount()
    wrapperOut.unmount()
  })
})
