import { invoke } from '@tauri-apps/api/core'
import { fetch as nativeFetch } from '@tauri-apps/plugin-http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MittEnum } from '@/enums/chat'
import { getClientProofAuditCounters, resetClientProofAuditCounters } from '../clientAuthProof'
import { __resetRuntimeFetchWarningForTests, getRuntimeAwareFetch } from '../runtimeFetch'
import { __resetSessionInvalidNotifierForTests } from '../sessionInvalidNotifier'

const { warnMock, debugMock, emitMock } = vi.hoisted(() => ({
  warnMock: vi.fn(),
  debugMock: vi.fn(),
  emitMock: vi.fn()
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn()
}))

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: vi.fn()
}))

vi.mock('@/composables/common/useMitt', () => ({
  useMitt: {
    emit: emitMock,
    on: vi.fn(),
    off: vi.fn()
  }
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    warn: warnMock,
    error: vi.fn(),
    info: vi.fn(),
    debug: debugMock
  })
}))

const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>
const nativeFetchMock = nativeFetch as unknown as ReturnType<typeof vi.fn>

function jsonErrorResponse(status: number, errcode: string): Response {
  const payload = { errcode, error: errcode }
  return {
    ok: false,
    status,
    headers: { get: () => null },
    clone: () => ({ json: async () => payload })
  } as unknown as Response
}

function okResponse(): Response {
  return { ok: true, status: 200, headers: { get: () => null } } as unknown as Response
}

let nonceCounter = 0

function mockSignedHeaders(): void {
  invokeMock.mockImplementation(async (_command: string, args: { method: string; path: string }) => {
    nonceCounter += 1
    return {
      proofVersion: '1',
      installId: 'install-1',
      keyId: 'key-1',
      timestamp: String(1700000000000 + nonceCounter),
      nonce: `nonce-${String(nonceCounter).padStart(16, '0')}`,
      tokenHash: 'a'.repeat(64),
      proof: `v1.payload-${args.method}-${nonceCounter}.signature`,
      publicKey: 'eyJjcnYiOiJQLTI1NiJ9'
    }
  })
}

describe('runtimeFetch client proof integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    __resetRuntimeFetchWarningForTests()
    __resetSessionInvalidNotifierForTests()
    resetClientProofAuditCounters()
    nonceCounter = 0
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {},
      location: { origin: 'http://localhost' }
    } as unknown as Window & { __TAURI_INTERNALS__: unknown })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('does not call the signing command when mode is off', async () => {
    nativeFetchMock.mockResolvedValue(okResponse())
    const runtimeFetch = getRuntimeAwareFetch()
    await runtimeFetch('http://localhost:8008/_matrix/client/v3/login', { method: 'POST' })
    expect(invokeMock).not.toHaveBeenCalled()
    expect(nativeFetchMock).toHaveBeenCalledWith('http://localhost:8008/_matrix/client/v3/login', {
      credentials: 'omit',
      method: 'POST'
    })
  })

  it('injects proof headers in enforce mode', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    nativeFetchMock.mockResolvedValue(okResponse())

    const runtimeFetch = getRuntimeAwareFetch()
    await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync?timeout=30000', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    })

    expect(invokeMock).toHaveBeenCalledWith('sign_client_proof', {
      method: 'GET',
      path: '/_matrix/client/v3/sync?timeout=30000',
      token: 'token-1',
      includePublicKey: false
    })
    const [, init] = nativeFetchMock.mock.calls[0] as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    expect(headers['X-Tjg-Proof-Version']).toBe('1')
    expect(headers['X-Tjg-Proof']).toContain('v1.payload-GET-1.signature')
    expect(headers.Authorization).toBe('Bearer token-1')
    expect(init.credentials).toBe('omit')
  })

  it('regenerates proof with a fresh nonce when the server reports replay', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    nativeFetchMock
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_PROOF_REPLAY'))
      .mockResolvedValueOnce(okResponse())

    const runtimeFetch = getRuntimeAwareFetch()
    const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    })

    expect(response.ok).toBe(true)
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(nativeFetchMock).toHaveBeenCalledTimes(2)
    const firstNonce = (nativeFetchMock.mock.calls[0][1] as RequestInit & { headers: Record<string, string> }).headers[
      'X-Tjg-Nonce'
    ]
    const secondNonce = (nativeFetchMock.mock.calls[1][1] as RequestInit & { headers: Record<string, string> }).headers[
      'X-Tjg-Nonce'
    ]
    expect(firstNonce).not.toBe(secondNonce)
  })

  it('emits SESSION_AUTH_INVALID when the device is revoked in enforce mode', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    nativeFetchMock.mockResolvedValue(jsonErrorResponse(403, 'M_CLIENT_REVOKED'))

    const runtimeFetch = getRuntimeAwareFetch()
    const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    })

    expect(response.status).toBe(403)
    expect(emitMock).toHaveBeenCalledWith(MittEnum.SESSION_AUTH_INVALID, {
      accessToken: 'token-1',
      reason: 'M_CLIENT_REVOKED'
    })
  })

  it('forbids browser fetch fallback in production enforce mode', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITEST', '')
    mockSignedHeaders()
    const browserFetch = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal('fetch', browserFetch)
    nativeFetchMock.mockRejectedValue(new Error('url not allowed on the configured scope'))

    const runtimeFetch = getRuntimeAwareFetch()
    await expect(runtimeFetch('http://localhost:8008/_matrix/client/v3/sync')).rejects.toThrow(/not allowed/)
    expect(browserFetch).not.toHaveBeenCalled()
  })

  it('keeps browser fetch fallback available outside production enforce', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    const browserFetch = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal('fetch', browserFetch)
    nativeFetchMock.mockRejectedValue(new Error('url not allowed on the configured scope'))

    const runtimeFetch = getRuntimeAwareFetch()
    const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync')
    expect(response.ok).toBe(true)
    expect(browserFetch).toHaveBeenCalledTimes(1)
  })

  it('retries M_CLIENT_PROOF_REPLAY exactly once and surfaces AppError when the retry also fails', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    nativeFetchMock
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_PROOF_REPLAY'))
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_PROOF_REPLAY'))

    const runtimeFetch = getRuntimeAwareFetch()
    const error = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    }).catch((caught: unknown) => caught)

    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(nativeFetchMock).toHaveBeenCalledTimes(2)
    expect(error).toMatchObject({
      kind: 'retryable',
      code: 'M_CLIENT_PROOF_REPLAY',
      errcode: 'M_CLIENT_PROOF_REPLAY',
      httpStatus: 403,
      category: 'client_proof',
      i18nKey: 'error.matrix.client_proof_replay'
    })
    expect(getClientProofAuditCounters()).toEqual({ injected: 2, failed: 0, replayRetried: 1, blocked: 1 })
  })

  it('surfaces AppError when the retry after M_CLIENT_PROOF_REQUIRED still fails', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    nativeFetchMock
      .mockResolvedValueOnce(jsonErrorResponse(401, 'M_CLIENT_PROOF_REQUIRED'))
      .mockResolvedValueOnce(jsonErrorResponse(401, 'M_CLIENT_PROOF_REQUIRED'))

    const runtimeFetch = getRuntimeAwareFetch()
    const error = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    }).catch((caught: unknown) => caught)

    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(nativeFetchMock).toHaveBeenCalledTimes(2)
    expect(error).toMatchObject({
      kind: 'retryable',
      code: 'M_CLIENT_PROOF_REQUIRED',
      errcode: 'M_CLIENT_PROOF_REQUIRED',
      httpStatus: 401,
      category: 'client_proof',
      i18nKey: 'error.matrix.client_proof_required'
    })
  })

  it('returns the retry response without blocking when the retry fails with M_UNKNOWN_TOKEN', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    nativeFetchMock
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_PROOF_REPLAY'))
      .mockResolvedValueOnce(jsonErrorResponse(401, 'M_UNKNOWN_TOKEN'))

    const runtimeFetch = getRuntimeAwareFetch()
    const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    })

    expect(response.status).toBe(401)
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(nativeFetchMock).toHaveBeenCalledTimes(2)
    expect(getClientProofAuditCounters()).toEqual({ injected: 2, failed: 0, replayRetried: 1, blocked: 0 })
  })

  it('returns the retry response without blocking when the retry is rate limited', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    nativeFetchMock
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_PROOF_REPLAY'))
      .mockResolvedValueOnce(jsonErrorResponse(429, 'M_LIMIT_EXCEEDED'))

    const runtimeFetch = getRuntimeAwareFetch()
    const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    })

    expect(response.status).toBe(429)
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(nativeFetchMock).toHaveBeenCalledTimes(2)
    expect(getClientProofAuditCounters()).toEqual({ injected: 2, failed: 0, replayRetried: 1, blocked: 0 })
  })

  it('records replay retries in audit mode without blocking the retried response', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    mockSignedHeaders()
    nativeFetchMock
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_PROOF_REPLAY'))
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_PROOF_REPLAY'))

    const runtimeFetch = getRuntimeAwareFetch()
    const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    })

    expect(response.status).toBe(403)
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(nativeFetchMock).toHaveBeenCalledTimes(2)
    expect(getClientProofAuditCounters()).toEqual({ injected: 2, failed: 0, replayRetried: 1, blocked: 0 })
  })

  it('emits CLIENT_PROOF_REJECTED with prompt payload when attestation is required', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    nativeFetchMock.mockResolvedValue(jsonErrorResponse(403, 'M_CLIENT_ATTESTATION_REQUIRED'))

    const runtimeFetch = getRuntimeAwareFetch()
    const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    })

    expect(response.status).toBe(403)
    expect(emitMock).toHaveBeenCalledWith(MittEnum.CLIENT_PROOF_REJECTED, {
      errcode: 'M_CLIENT_ATTESTATION_REQUIRED',
      url: 'http://localhost:8008/_matrix/client/v3/sync'
    })
  })

  it('emits CLIENT_PROOF_REJECTED when the replay retry is rejected by origin policy', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    mockSignedHeaders()
    nativeFetchMock
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_PROOF_REPLAY'))
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_FORBIDDEN'))

    const runtimeFetch = getRuntimeAwareFetch()
    const error = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    }).catch((caught: unknown) => caught)

    expect(error).toMatchObject({ code: 'M_CLIENT_FORBIDDEN', httpStatus: 403 })
    expect(emitMock).toHaveBeenCalledWith(MittEnum.CLIENT_PROOF_REJECTED, {
      errcode: 'M_CLIENT_FORBIDDEN',
      url: 'http://localhost:8008/_matrix/client/v3/sync'
    })
  })

  it('does not emit CLIENT_PROOF_REJECTED in audit mode', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    mockSignedHeaders()
    nativeFetchMock.mockResolvedValue(jsonErrorResponse(403, 'M_CLIENT_FORBIDDEN'))

    const runtimeFetch = getRuntimeAwareFetch()
    const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    })

    expect(response.status).toBe(403)
    expect(emitMock).not.toHaveBeenCalledWith(MittEnum.CLIENT_PROOF_REJECTED, expect.anything())
  })

  it('records injected and replayRetried counters on successful replay recovery', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    mockSignedHeaders()
    nativeFetchMock
      .mockResolvedValueOnce(jsonErrorResponse(403, 'M_CLIENT_PROOF_REPLAY'))
      .mockResolvedValueOnce(okResponse())

    const runtimeFetch = getRuntimeAwareFetch()
    const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer token-1' }
    })

    expect(response.ok).toBe(true)
    expect(getClientProofAuditCounters()).toEqual({ injected: 2, failed: 0, replayRetried: 1, blocked: 0 })
  })
})
