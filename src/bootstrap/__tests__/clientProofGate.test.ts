import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ClientProofError,
  getClientProofAuditCounters,
  resetClientProofAuditCounters
} from '@/services/matrix/network/clientAuthProof'
import { enforceClientProofIdentityGate, enforceClientProofStartupGate } from '../clientProofGate'

const { getClientDeviceIdentityMock, errorLogMock } = vi.hoisted(() => ({
  getClientDeviceIdentityMock: vi.fn(),
  errorLogMock: vi.fn()
}))

vi.mock('@/services/matrix/network/clientAuthProof', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/matrix/network/clientAuthProof')>()
  return {
    ...actual,
    getClientDeviceIdentity: getClientDeviceIdentityMock
  }
})

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    error: errorLogMock,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn()
  })
}))

const identityView = {
  installId: 'inst-1',
  keyId: 'key-1',
  publicKey: 'public-key',
  algorithm: 'ES256',
  proofVersion: 'TJG-Client-Proof-v1'
}

describe('clientProofGate', () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    getClientDeviceIdentityMock.mockReset()
    resetClientProofAuditCounters()
    document.body.innerHTML = '<div id="app"></div>'
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('does not block when proof mode is not enforce', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITEST', '')
    expect(enforceClientProofStartupGate()).toBe(false)
    expect(document.querySelector('[data-tjg-client-proof-gate]')).toBeNull()
  })

  it('does not block non-production builds without Tauri runtime', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', false)
    expect(enforceClientProofStartupGate()).toBe(false)
  })

  it('does not block production enforce builds running in Tauri', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITEST', '')
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} } as unknown as Window & { __TAURI_INTERNALS__: unknown })
    expect(enforceClientProofStartupGate()).toBe(false)
  })

  it('blocks production enforce builds outside Tauri and renders an unsupported page', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITEST', '')
    vi.stubGlobal('window', {} as unknown as Window & { __TAURI_INTERNALS__: unknown })

    expect(enforceClientProofStartupGate()).toBe(true)
    const gate = document.querySelector('[data-tjg-client-proof-gate="blocked"]')
    expect(gate).not.toBeNull()
    expect(gate?.getAttribute('role')).toBe('alert')
  })

  it('does not verify device identity outside production enforce mode', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITEST', '')
    getClientDeviceIdentityMock.mockRejectedValueOnce(new Error('keyring unavailable'))

    await expect(enforceClientProofIdentityGate()).resolves.toBe(false)
    expect(getClientDeviceIdentityMock).not.toHaveBeenCalled()
  })

  it('does not verify device identity in non-production enforce builds', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', false)
    getClientDeviceIdentityMock.mockRejectedValueOnce(new Error('keyring unavailable'))

    await expect(enforceClientProofIdentityGate()).resolves.toBe(false)
    expect(getClientDeviceIdentityMock).not.toHaveBeenCalled()
  })

  it('allows startup when device identity is available in production enforce mode', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITEST', '')
    getClientDeviceIdentityMock.mockResolvedValueOnce(identityView)

    await expect(enforceClientProofIdentityGate()).resolves.toBe(false)
    expect(getClientDeviceIdentityMock).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-tjg-client-proof-gate]')).toBeNull()
  })

  it('blocks startup with explicit error when device identity is unavailable in production enforce mode', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITEST', '')
    getClientDeviceIdentityMock.mockRejectedValueOnce(new Error('keyring unavailable'))

    await expect(enforceClientProofIdentityGate()).resolves.toBe(true)
    const gate = document.querySelector('[data-tjg-client-proof-gate="identity-failed"]')
    expect(gate).not.toBeNull()
    expect(gate?.getAttribute('role')).toBe('alert')
    expect(gate?.textContent).toContain('客户端安全密钥不可用')
  })

  it('counts blocked startup gate hits for diagnostics', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITEST', '')
    vi.stubGlobal('window', {} as unknown as Window & { __TAURI_INTERNALS__: unknown })

    expect(enforceClientProofStartupGate()).toBe(true)
    expect(getClientProofAuditCounters()).toEqual({ injected: 0, failed: 0, replayRetried: 0, blocked: 1 })
  })

  it('logs only the failure reason enum when identity verification blocks startup', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITEST', '')
    getClientDeviceIdentityMock.mockRejectedValueOnce(
      new ClientProofError('client device identity unavailable: RAW-KEYRING-DETAIL', 'identity_unavailable')
    )

    await expect(enforceClientProofIdentityGate()).resolves.toBe(true)
    expect(getClientProofAuditCounters().blocked).toBe(1)
    expect(errorLogMock).toHaveBeenCalledTimes(1)
    const message = String(errorLogMock.mock.calls[0]?.[0] ?? '')
    expect(message).toContain('reason=identity_unavailable')
    expect(message).not.toContain('RAW-KEYRING-DETAIL')
  })
})
