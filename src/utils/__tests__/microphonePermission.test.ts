import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { invokeMock, hasTauriRuntimeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  hasTauriRuntimeMock: vi.fn(() => false)
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))
vi.mock('@/utils/AppHarness', () => ({ hasTauriRuntime: hasTauriRuntimeMock }))

import { ensureMicrophonePermission, isMacNativeMicrophonePermission } from '@/utils/microphonePermission'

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
})
