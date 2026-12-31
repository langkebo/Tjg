import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { invokeMock, hasTauriRuntimeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  hasTauriRuntimeMock: vi.fn(() => false)
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))
vi.mock('@/utils/AppHarness', () => ({ hasTauriRuntime: hasTauriRuntimeMock }))

import {
  ensureCallMediaPermissions,
  ensureCameraPermission,
  ensureMicrophonePermission,
  isMacNativeCameraPermission,
  isMacNativeMicrophonePermission
} from '@/utils/microphonePermission'

describe('microphonePermission', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    hasTauriRuntimeMock.mockReset()
    hasTauriRuntimeMock.mockReturnValue(false)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('非 macOS Tauri 环境直接放行，不调用原生命令', async () => {
    await expect(ensureMicrophonePermission()).resolves.toBeUndefined()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('macOS 授权时调用原生命令并放行', async () => {
    hasTauriRuntimeMock.mockReturnValue(true)
    vi.stubEnv('TAURI_ENV_PLATFORM', 'darwin')
    invokeMock.mockResolvedValue(true)

    await expect(ensureMicrophonePermission()).resolves.toBeUndefined()
    expect(isMacNativeMicrophonePermission()).toBe(true)
    expect(invokeMock).toHaveBeenCalledWith('ensure_microphone_permission')
  })

  it('macOS 返回 false 时抛出权限拒绝错误', async () => {
    hasTauriRuntimeMock.mockReturnValue(true)
    vi.stubEnv('TAURI_ENV_PLATFORM', 'darwin')
    invokeMock.mockResolvedValue(false)

    await expect(ensureMicrophonePermission()).rejects.toThrow(/PermissionDenied/)
  })

  it('macOS 摄像头权限通过原生命令申请并在拒绝时抛错', async () => {
    hasTauriRuntimeMock.mockReturnValue(true)
    vi.stubEnv('TAURI_ENV_PLATFORM', 'darwin')
    invokeMock.mockResolvedValue(true)

    await expect(ensureCameraPermission()).resolves.toBeUndefined()
    expect(isMacNativeCameraPermission()).toBe(true)
    expect(invokeMock).toHaveBeenCalledWith('ensure_camera_permission')

    invokeMock.mockResolvedValue(false)
    await expect(ensureCameraPermission()).rejects.toThrow(/PermissionDenied/)
  })

  it('通话前按需申请麦克风与摄像头权限', async () => {
    hasTauriRuntimeMock.mockReturnValue(true)
    vi.stubEnv('TAURI_ENV_PLATFORM', 'darwin')
    invokeMock.mockResolvedValue(true)

    await ensureCallMediaPermissions({ audio: true, video: false })
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith('ensure_microphone_permission')

    invokeMock.mockClear()
    await ensureCallMediaPermissions({ audio: true, video: true })
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual([
      'ensure_microphone_permission',
      'ensure_camera_permission'
    ])
  })

  it('非 macOS 通话不调用原生权限命令', async () => {
    hasTauriRuntimeMock.mockReturnValue(true)
    vi.stubEnv('TAURI_ENV_PLATFORM', 'ios')

    await ensureCallMediaPermissions({ audio: true, video: true })
    expect(invokeMock).not.toHaveBeenCalled()
  })
})
