import { invoke } from '@tauri-apps/api/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyClientProofHeaders,
  ClientProofError,
  getClientProofMode,
  isClientProofEnabled,
  isClientProofEnforced
} from '../clientAuthProof'
import proofFixture from './fixtures/tjg-client-proof-v1-vectors.json'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn()
}))

const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>

const SIGNED_HEADERS = {
  proofVersion: '1',
  installId: 'install-1',
  keyId: 'key-1',
  timestamp: '1700000000000',
  nonce: 'nonce-1234567890abcdef',
  tokenHash: 'a'.repeat(64),
  proof: 'v1.payload.signature',
  publicKey: 'eyJjcnYiOiJQLTI1NiJ9'
}

function stubTauriWindow(): void {
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {},
    location: { origin: 'http://localhost' }
  } as unknown as Window & { __TAURI_INTERNALS__: unknown })
}

describe('clientAuthProof', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('defaults to off for missing or invalid VITE_CLIENT_PROOF_MODE', () => {
    expect(getClientProofMode()).toBe('off')
    expect(isClientProofEnabled()).toBe(false)
    expect(isClientProofEnforced()).toBe(false)

    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'unexpected')
    expect(getClientProofMode()).toBe('off')

    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    expect(getClientProofMode()).toBe('audit')
    expect(isClientProofEnabled()).toBe(true)
    expect(isClientProofEnforced()).toBe(false)

    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    expect(isClientProofEnforced()).toBe(true)
  })

  it('returns the same init object in off mode without invoking Rust', async () => {
    const init: RequestInit = { method: 'POST' }
    const result = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/login', init)
    expect(result).toBe(init)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('signs anonymous login requests with public key and token_hash', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValue(SIGNED_HEADERS)

    const init: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    }
    const result = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/login', init)

    expect(invokeMock).toHaveBeenCalledWith('sign_client_proof', {
      method: 'POST',
      path: '/_matrix/client/v3/login',
      token: null,
      includePublicKey: true
    })
    const headers = result?.headers as Record<string, string>
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers['X-Tjg-Proof-Version']).toBe('1')
    expect(headers['X-Tjg-Install-Id']).toBe('install-1')
    expect(headers['X-Tjg-Key-Id']).toBe('key-1')
    expect(headers['X-Tjg-Timestamp']).toBe('1700000000000')
    expect(headers['X-Tjg-Nonce']).toBe('nonce-1234567890abcdef')
    expect(headers['X-Tjg-Token-Hash']).toBe('a'.repeat(64))
    expect(headers['X-Tjg-Proof']).toBe('v1.payload.signature')
    expect(headers['X-Tjg-Public-Key']).toBe('eyJjcnYiOiJQLTI1NiJ9')
    expect(headers['X-Tjg-Platform']).toBeTruthy()
    expect(headers['X-Tjg-App-Version']).toBeTruthy()
    expect(result?.body).toBe('{}')
  })

  it('signs authenticated requests with the bearer token and preserves query', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValue({ ...SIGNED_HEADERS, publicKey: null })

    const init: RequestInit = {
      method: 'GET',
      headers: { Authorization: 'Bearer access-token' }
    }
    const result = await applyClientProofHeaders(
      'http://localhost:8008/_matrix/client/v3/sync?timeout=30000&since=s1',
      init
    )

    expect(invokeMock).toHaveBeenCalledWith('sign_client_proof', {
      method: 'GET',
      path: '/_matrix/client/v3/sync?timeout=30000&since=s1',
      token: 'access-token',
      includePublicKey: false
    })
    const headers = result?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer access-token')
    expect(headers['X-Tjg-Public-Key']).toBeUndefined()
  })

  it('signs refresh requests with the refresh_token from the body', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValue({
      ...SIGNED_HEADERS,
      tokenHash: 'b'.repeat(64),
      publicKey: null
    })

    const init: RequestInit = {
      method: 'POST',
      body: JSON.stringify({ refresh_token: 'refresh-token' })
    }
    const result = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/refresh', init)

    expect(invokeMock).toHaveBeenCalledWith('sign_client_proof', {
      method: 'POST',
      path: '/_matrix/client/v3/refresh',
      token: 'refresh-token',
      includePublicKey: false
    })
    const headers = result?.headers as Record<string, string>
    expect(headers['X-Tjg-Token-Hash']).toBe('b'.repeat(64))
  })

  it('throws in enforce mode when refresh_token is missing', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()

    await expect(
      applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/refresh', {
        method: 'POST',
        body: '{}'
      })
    ).rejects.toBeInstanceOf(ClientProofError)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('skips exempt paths, non-matrix urls and non-refresh anonymous routes as expected', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValue(SIGNED_HEADERS)

    const versionsInit: RequestInit = { method: 'GET' }
    expect(await applyClientProofHeaders('http://localhost:8008/_matrix/client/versions', versionsInit)).toBe(
      versionsInit
    )

    const healthInit: RequestInit = { method: 'GET' }
    expect(await applyClientProofHeaders('http://localhost:8008/health', healthInit)).toBe(healthInit)

    const thirdPartyInit: RequestInit = { method: 'GET' }
    expect(await applyClientProofHeaders('https://example.com/api/release', thirdPartyInit)).toBe(thirdPartyInit)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('audit mode degrades to the original init when signing fails', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    stubTauriWindow()
    invokeMock.mockRejectedValue(new Error('secure store unavailable'))

    const init: RequestInit = { method: 'GET', headers: { Authorization: 'Bearer x' } }
    const result = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', init)
    expect(result).toBe(init)
    expect(invokeMock).toHaveBeenCalledTimes(1)
  })

  it('enforce mode throws when signing fails', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockRejectedValue(new Error('secure store unavailable'))

    await expect(
      applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
        method: 'GET',
        headers: { Authorization: 'Bearer x' }
      })
    ).rejects.toBeInstanceOf(ClientProofError)
  })

  it('enforce mode throws without Tauri runtime', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubGlobal('window', undefined)

    await expect(
      applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
        method: 'GET',
        headers: { Authorization: 'Bearer x' }
      })
    ).rejects.toBeInstanceOf(ClientProofError)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('maps shared TJG-Client-Proof v1 contract fixture headers one-to-one', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    const vector = proofFixture.vectors.find((item) => item.name === 'anonymous_login_first_binding')
    expect(vector).toBeDefined()
    const expectedHeaders = vector?.headers as Record<string, string>
    const verify = vector?.verify as { method: string; path: string }
    invokeMock.mockResolvedValue({
      proofVersion: expectedHeaders['X-Tjg-Proof-Version'],
      installId: expectedHeaders['X-Tjg-Install-Id'],
      keyId: expectedHeaders['X-Tjg-Key-Id'],
      timestamp: expectedHeaders['X-Tjg-Timestamp'],
      nonce: expectedHeaders['X-Tjg-Nonce'],
      tokenHash: expectedHeaders['X-Tjg-Token-Hash'],
      proof: expectedHeaders['X-Tjg-Proof'],
      publicKey: expectedHeaders['X-Tjg-Public-Key']
    })

    const result = await applyClientProofHeaders(`http://localhost:8008${verify.path}`, {
      method: verify.method,
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    })

    expect(invokeMock).toHaveBeenCalledWith('sign_client_proof', {
      method: verify.method,
      path: verify.path,
      token: null,
      includePublicKey: true
    })
    const headers = result?.headers as Record<string, string>
    for (const name of Object.keys(expectedHeaders)) {
      expect(headers[name]).toBe(expectedHeaders[name])
    }
  })
})
