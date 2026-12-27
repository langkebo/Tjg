import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMitt } from '@/composables/common/useMitt'
import { MittEnum } from '@/enums'

const {
  logoutMock,
  handleRemoteLoginExpiredMock,
  resetClientDeviceIdentityMock,
  clearAuthenticatedMediaCacheMock,
  isLoginInFlightMock,
  isSessionLogoutInFlightMock,
  hasAuthenticatedSessionMock,
  getAccessTokenMock,
  loggerMock
} = vi.hoisted(() => ({
  logoutMock: vi.fn(),
  handleRemoteLoginExpiredMock: vi.fn(),
  resetClientDeviceIdentityMock: vi.fn(),
  clearAuthenticatedMediaCacheMock: vi.fn(),
  isLoginInFlightMock: vi.fn(),
  isSessionLogoutInFlightMock: vi.fn(),
  hasAuthenticatedSessionMock: vi.fn(),
  getAccessTokenMock: vi.fn(),
  loggerMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: { getCurrent: () => ({ label: 'home' }) }
}))

vi.mock('@/composables/usePlatform', () => ({ isDesktop: () => false }))

vi.mock('@/platform/sessionEventStrategy', () => ({
  getSessionEventStrategy: () => ({ handleRemoteLoginExpired: handleRemoteLoginExpiredMock })
}))

vi.mock('@/services/matrix/auth/sessionLogoutState', () => ({
  isSessionLogoutInFlight: isSessionLogoutInFlightMock
}))

vi.mock('@/utils/AppHarness', () => ({ hasTauriRuntime: () => true }))

vi.mock('@/utils/Logger', () => ({ createLogger: () => loggerMock }))

vi.mock('@/shared/composables/useLoginFlow', () => ({
  isLoginInFlight: isLoginInFlightMock,
  useLoginFlow: () => ({ logout: logoutMock })
}))

vi.mock('@/services/matrix/MatrixClientService', () => ({
  matrixClientService: { getAccessToken: getAccessTokenMock }
}))

vi.mock('@/services/matrix/auth/SessionOrchestrator', () => ({
  sessionOrchestrator: { hasAuthenticatedSession: hasAuthenticatedSessionMock }
}))

vi.mock('@/services/matrix/network/clientAuthProof', () => ({
  resetClientDeviceIdentity: resetClientDeviceIdentityMock
}))

vi.mock('@/services/matrix/media/authMediaCache', () => ({
  clearAuthenticatedMediaCache: clearAuthenticatedMediaCacheMock
}))

import { registerSessionAuthInvalidHandler } from '../wsSessionAuthInvalidHandler'

const onLoggedOut = vi.fn()
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('wsSessionAuthInvalidHandler', () => {
  beforeAll(() => {
    registerSessionAuthInvalidHandler(onLoggedOut)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    logoutMock.mockResolvedValue(undefined)
    resetClientDeviceIdentityMock.mockResolvedValue({
      installId: 'install-new',
      keyId: 'key-new',
      publicKey: 'pub-new',
      algorithm: 'ES256',
      proofVersion: '1'
    })
    handleRemoteLoginExpiredMock.mockImplementation(async ({ logout, onLoggedOut: done, reason }) => {
      await logout()
      done()
      if (reason === 'M_CLIENT_REVOKED') throw new Error('logout window failure')
    })
    isLoginInFlightMock.mockReturnValue(false)
    isSessionLogoutInFlightMock.mockReturnValue(false)
    hasAuthenticatedSessionMock.mockResolvedValue(true)
    getAccessTokenMock.mockReturnValue('token-current')
  })

  it('rotates device identity and clears media cache even without an active session on M_CLIENT_REVOKED', async () => {
    hasAuthenticatedSessionMock.mockResolvedValue(false)
    getAccessTokenMock.mockReturnValue(null)

    useMitt.emit(MittEnum.SESSION_AUTH_INVALID, { reason: 'M_CLIENT_REVOKED' })

    await vi.waitFor(() => expect(resetClientDeviceIdentityMock).toHaveBeenCalledTimes(1))
    await flush()
    expect(clearAuthenticatedMediaCacheMock).toHaveBeenCalledTimes(1)
    expect(handleRemoteLoginExpiredMock).not.toHaveBeenCalled()
    expect(logoutMock).not.toHaveBeenCalled()
  })

  it('logs out with revoked reason, still rotates identity when logout throws, and clears media cache', async () => {
    useMitt.emit(MittEnum.SESSION_AUTH_INVALID, {
      accessToken: 'token-current',
      reason: 'M_CLIENT_REVOKED'
    })

    await vi.waitFor(() => expect(resetClientDeviceIdentityMock).toHaveBeenCalledTimes(1))
    await flush()
    expect(handleRemoteLoginExpiredMock).toHaveBeenCalledWith({
      logout: logoutMock,
      onLoggedOut,
      reason: 'M_CLIENT_REVOKED'
    })
    expect(logoutMock).toHaveBeenCalledTimes(1)
    expect(clearAuthenticatedMediaCacheMock).toHaveBeenCalledTimes(1)
    expect(loggerMock.error).toHaveBeenCalledWith(expect.stringContaining('处理会话失效登出失败'))
  })

  it('keeps device identity for non-revoked remote login expiry and omits reason key', async () => {
    handleRemoteLoginExpiredMock.mockImplementation(async ({ logout, onLoggedOut: done }) => {
      await logout()
      done()
    })

    useMitt.emit(MittEnum.SESSION_AUTH_INVALID, {
      accessToken: 'token-current'
    })

    await vi.waitFor(() => expect(handleRemoteLoginExpiredMock).toHaveBeenCalledTimes(1))
    await flush()
    expect(handleRemoteLoginExpiredMock).toHaveBeenCalledWith({
      logout: logoutMock,
      onLoggedOut
    })
    expect(resetClientDeviceIdentityMock).not.toHaveBeenCalled()
    expect(clearAuthenticatedMediaCacheMock).not.toHaveBeenCalled()
  })

  it('ignores stale token 401 broadcasts without rotating identity or clearing media cache', async () => {
    getAccessTokenMock.mockReturnValue('token-new')

    useMitt.emit(MittEnum.SESSION_AUTH_INVALID, {
      accessToken: 'token-old',
      reason: 'M_CLIENT_REVOKED'
    })

    await flush()
    expect(hasAuthenticatedSessionMock).not.toHaveBeenCalled()
    expect(resetClientDeviceIdentityMock).not.toHaveBeenCalled()
    expect(clearAuthenticatedMediaCacheMock).not.toHaveBeenCalled()
    expect(handleRemoteLoginExpiredMock).not.toHaveBeenCalled()
  })
})
