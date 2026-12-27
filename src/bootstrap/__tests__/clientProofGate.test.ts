import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enforceClientProofIdentityGate, enforceClientProofStartupGate } from '../clientProofGate'

const { getClientDeviceIdentityMock } = vi.hoisted(() => ({
  getClientDeviceIdentityMock: vi.fn()
}))

vi.mock('@/services/matrix/network/clientAuthProof', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/matrix/network/clientAuthProof')>()
  return {
    ...actual,
    getClientDeviceIdentity: getClientDeviceIdentityMock
  }
})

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
    getClientDeviceIdentityMock.mockReset()
    document.body.innerHTML = '<div id="app"></div>'
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('does not block when proof mode is not enforce', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    vi.stubEnv('PROD', true)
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
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} } as unknown as Window & { __TAURI_INTERNALS__: unknown })
    expect(enforceClientProofStartupGate()).toBe(false)
  })

  it('blocks production enforce builds outside Tauri and renders an unsupported page', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubGlobal('window', {} as unknown as Window & { __TAURI_INTERNALS__: unknown })

    expect(enforceClientProofStartupGate()).toBe(true)
    const gate = document.querySelector('[data-tjg-client-proof-gate="blocked"]')
    expect(gate).not.toBeNull()
    expect(gate?.getAttribute('role')).toBe('alert')
  })

  it('does not verify device identity outside production enforce mode', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    vi.stubEnv('PROD', true)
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
    getClientDeviceIdentityMock.mockResolvedValueOnce(identityView)

    await expect(enforceClientProofIdentityGate()).resolves.toBe(false)
    expect(getClientDeviceIdentityMock).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-tjg-client-proof-gate]')).toBeNull()
  })

  it('blocks startup with explicit error when device identity is unavailable in production enforce mode', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    getClientDeviceIdentityMock.mockRejectedValueOnce(new Error('keyring unavailable'))

    await expect(enforceClientProofIdentityGate()).resolves.toBe(true)
    const gate = document.querySelector('[data-tjg-client-proof-gate="identity-failed"]')
    expect(gate).not.toBeNull()
    expect(gate?.getAttribute('role')).toBe('alert')
    expect(gate?.textContent).toContain('客户端安全密钥不可用')
  })
})
