import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'

const { showFeedbackMock, startRecordingMock, stopRecordingMock, getVoiceConfigMock, loggerErrorMock } = vi.hoisted(
  () => ({
    showFeedbackMock: vi.fn(),
    startRecordingMock: vi.fn(),
    stopRecordingMock: vi.fn(),
    getVoiceConfigMock: vi.fn(),
    loggerErrorMock: vi.fn()
  })
)

vi.mock('@tauri-apps/plugin-fs', () => ({
  create: vi.fn(),
  exists: vi.fn(),
  mkdir: vi.fn(),
  readFile: vi.fn()
}))

vi.mock('tauri-plugin-mic-recorder-api', () => ({
  startRecording: startRecordingMock,
  stopRecording: stopRecordingMock
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({ showFeedback: showFeedbackMock })
}))

vi.mock('@/composables/common/useUpload', () => ({
  useUpload: () => ({ generateHashKey: vi.fn() })
}))

vi.mock('@/services/matrix/media/MatrixVoiceService', () => ({
  matrixVoiceService: {
    getVoiceConfig: getVoiceConfigMock
  }
}))

vi.mock('@/services/timerWorkerHost', () => ({
  acquireTimerWorker: () => ({
    onMessage: vi.fn(),
    onError: vi.fn(),
    postMessage: vi.fn(),
    release: vi.fn()
  })
}))

vi.mock('@/stores/domains/user/user', () => ({
  useUserStore: () => ({ userInfo: { uid: 'test-user' } })
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: loggerErrorMock
  })
}))

import { useVoiceRecordRust } from '../useVoiceRecordRust'

type RecorderOptions = Parameters<typeof useVoiceRecordRust>[0]

const mountRecorder = (options: RecorderOptions = {}) => {
  let recorder!: ReturnType<typeof useVoiceRecordRust>
  const wrapper = mount(
    defineComponent({
      setup() {
        recorder = useVoiceRecordRust(options)
        return () => h('div')
      }
    })
  )
  return { wrapper, recorder }
}

describe('useVoiceRecordRust permission handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getVoiceConfigMock.mockResolvedValue({ maxDuration: 60 })
    startRecordingMock.mockResolvedValue(undefined)
    stopRecordingMock.mockResolvedValue(null)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('maps desktop plugin NotAllowedError to permission feedback without starting recording', async () => {
    const denied = new DOMException('Permission denied', 'NotAllowedError')
    startRecordingMock.mockRejectedValueOnce(denied)
    const onStart = vi.fn()
    const onError = vi.fn()
    const { wrapper, recorder } = mountRecorder({ onStart, onError })

    await recorder.startRecording()

    expect(showFeedbackMock).toHaveBeenCalledWith('麦克风权限被拒绝，请在系统设置中开启', 'error')
    expect(onError).toHaveBeenCalledWith('permission', '麦克风权限被拒绝')
    expect(onStart).not.toHaveBeenCalled()
    expect(recorder.isRecording.value).toBe(false)
    expect(loggerErrorMock).toHaveBeenCalledWith('开始录音失败:', denied)
    wrapper.unmount()
  })

  it('maps web getUserMedia NotAllowedError on Android to permission feedback', async () => {
    vi.stubEnv('TAURI_ENV_PLATFORM', 'android')
    const denied = new DOMException('Permission denied', 'NotAllowedError')
    const getUserMedia = vi.fn().mockRejectedValue(denied)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia }
    })
    vi.stubGlobal(
      'MediaRecorder',
      class {
        static isTypeSupported = () => true
      }
    )
    const onStart = vi.fn()
    const onError = vi.fn()
    const { wrapper, recorder } = mountRecorder({ onStart, onError })

    await recorder.startRecording()

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    })
    expect(startRecordingMock).not.toHaveBeenCalled()
    expect(showFeedbackMock).toHaveBeenCalledWith('麦克风权限被拒绝，请在系统设置中开启', 'error')
    expect(onError).toHaveBeenCalledWith('permission', '麦克风权限被拒绝')
    expect(onStart).not.toHaveBeenCalled()
    expect(recorder.isRecording.value).toBe(false)
    wrapper.unmount()
  })

  it('classifies non-permission recording failures as unknown errors', async () => {
    const failure = new Error('device busy')
    startRecordingMock.mockRejectedValueOnce(failure)
    const onError = vi.fn()
    const { wrapper, recorder } = mountRecorder({ onError })

    await recorder.startRecording()

    expect(showFeedbackMock).toHaveBeenCalledWith('录音失败', 'error')
    expect(onError).toHaveBeenCalledWith('unknown', '录音失败')
    expect(recorder.isRecording.value).toBe(false)
    wrapper.unmount()
  })
})
