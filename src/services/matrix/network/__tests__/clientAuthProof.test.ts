import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { invoke } from '@tauri-apps/api/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMitt } from '@/composables/common/useMitt'
import { MittEnum } from '@/enums'
import {
  __resetClientClockOffsetForTests,
  __resetClientProofWarningsForTests,
  applyClientProofHeaders,
  buildClientProofHeaderEntries,
  buildClientProofSigningInput,
  CLIENT_PROOF_ATTESTATION_HEADER,
  CLIENT_PROOF_HEADER_NAMES,
  CLIENT_PROOF_KEY_BACKING_HEADER,
  CLIENT_PROOF_VERSION,
  ClientProofError,
  calibrateClientClockFromResponse,
  calibrateClientClockFromServer,
  calibrateClientClockFromServerTime,
  ensureClientClockCalibrated,
  getClientClockOffsetMs,
  getClientDeviceIdentityHealth,
  getClientProofAuditCounters,
  getClientProofMode,
  isClientProofEnabled,
  isClientProofEnforced,
  reportClientDeviceIdentityHealth,
  resetClientProofAuditCounters
} from '../clientAuthProof'
import clientProofRoutes from '../clientProofRoutes.json'
import { sha256Hex } from '../sha256Hex'
import proofFixture from './fixtures/tjg-client-proof-v1-vectors.json'

const { warnMock } = vi.hoisted(() => ({
  warnMock: vi.fn()
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn()
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    warn: warnMock,
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn()
  })
}))

const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>

interface ProofFixtureVector {
  name: string
  headers: Record<string, string>
  payload: {
    install_id: string
    key_id: string
    ts: number
    nonce: string
    method: string
    path: string
    token_hash: string
  }
  signing_input: string
  proof: string
  expected: { valid: boolean; matrix_code: string | null }
}

const fixture = proofFixture as unknown as {
  test_key: {
    public_key_jwk: { crv: string; kty: string; x: string; y: string }
    canonical_public_jwk: string
    key_id: string
  }
  vectors: ProofFixtureVector[]
}

function base64urlSha256Prefix(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest().subarray(0, 16).toString('base64url')
}

function listSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'fixtures') continue
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(fullPath))
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.vue')) {
      files.push(fullPath)
    }
  }
  return files
}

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
    resetClientProofAuditCounters()
    __resetClientProofWarningsForTests()
    __resetClientClockOffsetForTests()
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

  it('signs anonymous guest probes with the public key and no bearer token', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValue(SIGNED_HEADERS)

    const result = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/account/guest', {
      method: 'GET'
    })

    expect(invokeMock).toHaveBeenCalledWith('sign_client_proof', {
      method: 'GET',
      path: '/_matrix/client/v3/account/guest',
      token: null,
      includePublicKey: true
    })
    const headers = result?.headers as Record<string, string>
    expect(headers['X-Tjg-Public-Key']).toBe('eyJjcnYiOiJQLTI1NiJ9')
  })

  it('classifies every shared anonymous route fixture path as anonymous semantics', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValue(SIGNED_HEADERS)

    for (const path of clientProofRoutes.anonymous_paths) {
      invokeMock.mockClear()
      await applyClientProofHeaders(`http://localhost:8008${path}`, { method: 'GET' })
      expect(invokeMock, path).toHaveBeenCalledWith('sign_client_proof', {
        method: 'GET',
        path,
        token: null,
        includePublicKey: true
      })
    }
  })

  it('classifies non-anonymous fixture examples such as account/deactivate as access semantics', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValue({ ...SIGNED_HEADERS, publicKey: null })

    for (const path of clientProofRoutes.non_anonymous_examples) {
      invokeMock.mockClear()
      const result = await applyClientProofHeaders(`http://localhost:8008${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer access-token' }
      })
      expect(invokeMock, path).toHaveBeenCalledWith('sign_client_proof', {
        method: 'POST',
        path,
        token: 'access-token',
        includePublicKey: false
      })
      const headers = result?.headers as Record<string, string>
      expect(headers['X-Tjg-Public-Key'], path).toBeUndefined()
    }
  })

  it('keeps the route fixture aligned with the synapse-rust contract fixture when present', () => {
    const repoRoot = resolve(__dirname, '../../../../..')
    const contractFixturePath = resolve(
      repoRoot,
      '../synapse-rust/docs/contracts/fixtures/tjg-client-proof-v1-routes.json'
    )
    if (!existsSync(contractFixturePath)) return
    expect(readFileSync(contractFixturePath, 'utf8')).toBe(
      readFileSync(resolve(__dirname, '../clientProofRoutes.json'), 'utf8')
    )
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

  it('persists degraded backing, broadcasts user warning and reports X-Tjg-Key-Backing on login/refresh', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value)
      },
      removeItem: (key: string) => {
        storage.delete(key)
      }
    })
    const emitSpy = vi.spyOn(useMitt, 'emit')
    invokeMock.mockResolvedValueOnce({
      installId: 'install-1',
      keyId: 'key-1',
      publicKey: 'pub',
      algorithm: 'ES256',
      proofVersion: '1',
      backing: 'software',
      degraded: true
    })

    const identity = await reportClientDeviceIdentityHealth()
    expect(identity?.backing).toBe('software')
    expect(getClientDeviceIdentityHealth()).toMatchObject({ backing: 'software', degraded: true })
    const persisted = JSON.parse(storage.get('tjg.client-proof.device-identity-health:v1') ?? '{}')
    expect(persisted).toMatchObject({ backing: 'software', degraded: true })
    expect(emitSpy).toHaveBeenCalledWith(MittEnum.CLIENT_KEY_DEGRADED, { backing: 'software', degraded: true })

    invokeMock.mockResolvedValue(SIGNED_HEADERS)
    const login = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/login', {
      method: 'POST',
      body: '{}'
    })
    const loginHeaders = login?.headers as Record<string, string>
    expect(loginHeaders[CLIENT_PROOF_KEY_BACKING_HEADER]).toBe('software')

    const refresh = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/refresh', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: 'refresh-token' })
    })
    const refreshHeaders = refresh?.headers as Record<string, string>
    expect(refreshHeaders[CLIENT_PROOF_KEY_BACKING_HEADER]).toBe('software')

    const sync = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer access-token' }
    })
    const syncHeaders = sync?.headers as Record<string, string>
    expect(syncHeaders[CLIENT_PROOF_KEY_BACKING_HEADER]).toBeUndefined()
    emitSpy.mockRestore()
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

describe('TJG-Client-Proof v1 contract vectors', () => {
  it('derives canonical public JWK and key_id from the shared P-256 key', () => {
    const { public_key_jwk: publicJwk, canonical_public_jwk: canonical, key_id: keyId } = fixture.test_key
    expect(Object.keys(publicJwk)).toEqual(['crv', 'kty', 'x', 'y'])
    expect(publicJwk).not.toHaveProperty('d')

    const canonicalString = JSON.stringify({
      crv: publicJwk.crv,
      kty: publicJwk.kty,
      x: publicJwk.x,
      y: publicJwk.y
    })
    expect(canonicalString).toBe(canonical)
    expect(base64urlSha256Prefix(canonicalString)).toBe(keyId)
    expect(Buffer.from(publicJwk.x, 'base64url')).toHaveLength(32)
    expect(Buffer.from(publicJwk.y, 'base64url')).toHaveLength(32)
  })

  it('keeps contract header names and order aligned with the shared fixture', () => {
    const firstBinding = fixture.vectors.find((item) => item.name === 'anonymous_login_first_binding')
    expect(firstBinding).toBeDefined()
    const expected = firstBinding?.headers ?? {}
    expect(Object.keys(expected)).toEqual([...CLIENT_PROOF_HEADER_NAMES])
    expect(CLIENT_PROOF_VERSION).toBe('1')
    expect(expected['X-Tjg-Proof-Version']).toBe(CLIENT_PROOF_VERSION)

    const entries = buildClientProofHeaderEntries({
      proofVersion: expected['X-Tjg-Proof-Version'],
      installId: expected['X-Tjg-Install-Id'],
      keyId: expected['X-Tjg-Key-Id'],
      timestamp: expected['X-Tjg-Timestamp'],
      nonce: expected['X-Tjg-Nonce'],
      tokenHash: expected['X-Tjg-Token-Hash'],
      proof: expected['X-Tjg-Proof'],
      publicKey: expected['X-Tjg-Public-Key']
    })
    expect(entries).toEqual(Object.entries(expected))

    const withoutPublicKey = buildClientProofHeaderEntries({
      proofVersion: expected['X-Tjg-Proof-Version'],
      installId: expected['X-Tjg-Install-Id'],
      keyId: expected['X-Tjg-Key-Id'],
      timestamp: expected['X-Tjg-Timestamp'],
      nonce: expected['X-Tjg-Nonce'],
      tokenHash: expected['X-Tjg-Token-Hash'],
      proof: expected['X-Tjg-Proof'],
      publicKey: null
    })
    expect(withoutPublicKey.map(([name]) => name)).toEqual(
      [...CLIENT_PROOF_HEADER_NAMES].filter((name) => name !== 'X-Tjg-Public-Key')
    )
  })

  it('injects X-Tjg contract headers in deterministic order', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    const firstBinding = fixture.vectors.find((item) => item.name === 'anonymous_login_first_binding')
    const expected = firstBinding?.headers ?? {}
    invokeMock.mockResolvedValue({
      proofVersion: expected['X-Tjg-Proof-Version'],
      installId: expected['X-Tjg-Install-Id'],
      keyId: expected['X-Tjg-Key-Id'],
      timestamp: expected['X-Tjg-Timestamp'],
      nonce: expected['X-Tjg-Nonce'],
      tokenHash: expected['X-Tjg-Token-Hash'],
      proof: expected['X-Tjg-Proof'],
      publicKey: expected['X-Tjg-Public-Key']
    })

    const result = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    })
    const headers = result?.headers as Record<string, string>
    expect(Object.keys(headers).filter((name) => name.startsWith('X-Tjg-'))).toEqual([
      ...CLIENT_PROOF_HEADER_NAMES,
      'X-Tjg-Platform',
      'X-Tjg-App-Version'
    ])
    expect(headers['X-Tjg-Proof-Version']).toBe(CLIENT_PROOF_VERSION)
  })

  it('concatenates signing payloads exactly like the shared vectors', () => {
    for (const vector of fixture.vectors) {
      const signingInput = buildClientProofSigningInput({
        installId: vector.payload.install_id,
        keyId: vector.payload.key_id,
        timestamp: vector.payload.ts,
        nonce: vector.payload.nonce,
        method: vector.payload.method.toLowerCase(),
        path: vector.payload.path,
        tokenHash: vector.payload.token_hash
      })
      expect(signingInput, vector.name).toBe(vector.signing_input)
    }
  })

  it('encodes proof as v1.<payload>.<r||s> with a 64-byte base64url signature', () => {
    const publicKey = createPublicKey({
      key: fixture.test_key.public_key_jwk,
      format: 'jwk'
    })
    for (const vector of fixture.vectors) {
      const parts = vector.proof.split('.')
      expect(parts, vector.name).toHaveLength(3)
      const [version, payloadB64, signatureB64] = parts
      expect(version, vector.name).toBe('v1')

      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>
      expect(payload, vector.name).toEqual(vector.payload)
      expect(payload, vector.name).not.toHaveProperty('d')

      const signature = Buffer.from(signatureB64, 'base64url')
      expect(signature, vector.name).toHaveLength(64)
      expect(vector.headers['X-Tjg-Proof'], vector.name).toBe(vector.proof)

      const signatureValid = verifySignature(
        'sha256',
        Buffer.from(vector.signing_input, 'utf8'),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        signature
      )
      expect(signatureValid, vector.name).toBe(vector.name !== 'tampered_signature')
    }
  })
})

describe('TJG-Client-Proof v1 clock calibration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    __resetClientClockOffsetForTests()
    __resetClientProofWarningsForTests()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    __resetClientClockOffsetForTests()
  })

  it('calibrates from Date or X-Tjg-Server-Time response headers', () => {
    const dateServerMs = Date.now() + 60_000
    expect(
      calibrateClientClockFromResponse({
        headers: new Headers({ date: new Date(dateServerMs).toUTCString() })
      })
    ).toBe(true)
    expect(Math.abs(getClientClockOffsetMs() - 60_000)).toBeLessThan(2000)

    __resetClientClockOffsetForTests()
    const headerServerMs = Date.now() + 120_000
    expect(
      calibrateClientClockFromResponse({
        headers: new Headers({ 'x-tjg-server-time': String(headerServerMs) })
      })
    ).toBe(true)
    expect(Math.abs(getClientClockOffsetMs() - 120_000)).toBeLessThan(2000)
  })

  it('falls back to server_time_ms body when browser cannot read cross-origin Date', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    const serverMs = Date.now() + 120_000
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ versions: ['v1.11'], server_time_ms: serverMs }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    )
    const calibrated = await calibrateClientClockFromServer('http://localhost:8008', fetchImpl as typeof fetch)
    expect(calibrated).toBe(true)
    expect(Math.abs(getClientClockOffsetMs() - 120_000)).toBeLessThan(2000)
  })

  it('calibrates proactively before login and signs with calibrated timestampMs', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    const serverMs = Date.now() + 180_000
    let requestedUrl = ''
    const fetchImpl = vi.fn(async (input: unknown, _init?: unknown) => {
      requestedUrl = String(input)
      return new Response('{}', {
        status: 200,
        headers: { 'x-tjg-server-time': String(serverMs) }
      })
    })
    await ensureClientClockCalibrated('http://localhost:8008', fetchImpl as typeof fetch)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(requestedUrl).toBe('http://localhost:8008/_matrix/client/versions')

    invokeMock.mockResolvedValue({ ...SIGNED_HEADERS, publicKey: null })
    await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer x' }
    })
    const signCall = invokeMock.mock.calls.find(([cmd]) => cmd === 'sign_client_proof')
    expect(signCall).toBeDefined()
    if (!signCall) return
    expect(signCall[1]).toMatchObject({
      timestampMs: expect.any(Number)
    })
    expect((signCall[1] as { timestampMs: number }).timestampMs).toBeGreaterThan(Date.now() + 170_000)
  })

  it('applies explicit server-time calibrations only beyond the skew threshold', () => {
    expect(calibrateClientClockFromServerTime(Date.now() + 1000)).toBe(false)
    expect(calibrateClientClockFromServerTime(Date.now() + 90_000)).toBe(true)
    expect(getClientClockOffsetMs()).toBeGreaterThan(80_000)
  })
})

describe('TJG-Client-Proof v1 optional attestation (ninth signing line)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('computes lowercase sha256 hex identical to node:crypto', () => {
    for (const sample of ['', 'abc', '平台证明-token-123']) {
      const expected = createHash('sha256').update(sample, 'utf8').digest('hex')
      expect(sha256Hex(sample), sample).toBe(expected)
    }
  })

  it('appends sha256_hex(attestation.trim()) as the ninth line only when attestation is present', () => {
    const base = {
      installId: 'install-1',
      keyId: 'key-1',
      timestamp: '1700000000000',
      nonce: 'nonce-1234567890abcdef',
      method: 'get',
      path: '/_matrix/client/v3/sync?timeout=30000',
      tokenHash: 'a'.repeat(64)
    }
    const eightLines = buildClientProofSigningInput(base)
    expect(eightLines.split('\n')).toHaveLength(8)

    const withAttestation = buildClientProofSigningInput({
      ...base,
      attestation: '  platform-attestation-token  '
    })
    expect(withAttestation).toBe(
      `${eightLines}\n${createHash('sha256').update('platform-attestation-token', 'utf8').digest('hex')}`
    )
    expect(withAttestation.split('\n')).toHaveLength(9)

    expect(buildClientProofSigningInput({ ...base, attestation: '   ' })).toBe(eightLines)
    expect(buildClientProofSigningInput({ ...base, attestation: null })).toBe(eightLines)
  })

  it('emits X-Tjg-Attestation header only when the signed response carries a non-empty attestation', () => {
    const proofHeaders = {
      proofVersion: '1',
      installId: 'install-1',
      keyId: 'key-1',
      timestamp: '1700000000000',
      nonce: 'nonce-1234567890abcdef',
      tokenHash: 'a'.repeat(64),
      proof: 'v1.payload.signature',
      publicKey: null
    }
    const entries = buildClientProofHeaderEntries({ ...proofHeaders, attestation: ' attestation-token ' })
    expect(entries.at(-1)).toEqual([CLIENT_PROOF_ATTESTATION_HEADER, 'attestation-token'])
    expect(entries.map(([name]) => name)).not.toContain('X-Tjg-Public-Key')

    expect(buildClientProofHeaderEntries({ ...proofHeaders, attestation: '   ' }).map(([name]) => name)).not.toContain(
      CLIENT_PROOF_ATTESTATION_HEADER
    )
    expect(buildClientProofHeaderEntries(proofHeaders).map(([name]) => name)).not.toContain(
      CLIENT_PROOF_ATTESTATION_HEADER
    )
  })

  it('forwards attestation headers from the signed response and drops stale ones', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValueOnce({ ...SIGNED_HEADERS, attestation: ' attestation-token ' })
    const withAttestation = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer access-token' }
    })
    const headers = withAttestation?.headers as Record<string, string>
    expect(headers[CLIENT_PROOF_ATTESTATION_HEADER]).toBe('attestation-token')

    invokeMock.mockResolvedValueOnce({ ...SIGNED_HEADERS })
    const withoutAttestation = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer access-token', [CLIENT_PROOF_ATTESTATION_HEADER]: 'stale-token' }
    })
    const nextHeaders = withoutAttestation?.headers as Record<string, string>
    expect(nextHeaders[CLIENT_PROOF_ATTESTATION_HEADER]).toBeUndefined()
  })

  it('replaces case-variant stale proof headers without duplicate keys', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValueOnce({ ...SIGNED_HEADERS, publicKey: null, attestation: 'fresh-token' })
    const result = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer access-token',
        'x-tjg-attestation': 'stale-token',
        'x-tjg-public-key': 'stale-public-key',
        'x-tjg-proof': 'v1.stale.signature',
        'x-tjg-platform': 'windows'
      }
    })
    const headers = result?.headers as Record<string, string>
    const lowerKeys = Object.keys(headers).map((key) => key.toLowerCase())
    expect(lowerKeys.filter((key) => key === 'x-tjg-attestation')).toHaveLength(1)
    expect(lowerKeys.filter((key) => key === 'x-tjg-proof')).toHaveLength(1)
    expect(lowerKeys).not.toContain('x-tjg-public-key')
    expect(headers[CLIENT_PROOF_ATTESTATION_HEADER]).toBe('fresh-token')
    expect(headers['X-Tjg-Proof']).toBe(SIGNED_HEADERS.proof)
    expect(headers['X-Tjg-Platform']).toBe('windows')
  })
})

describe('client proof audit counters and privacy boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    resetClientProofAuditCounters()
    __resetClientProofWarningsForTests()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('counts injected and failed proofs in audit mode without blocking requests', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    stubTauriWindow()
    invokeMock.mockResolvedValueOnce(SIGNED_HEADERS)

    const okInit: RequestInit = { method: 'GET', headers: { Authorization: 'Bearer x' } }
    const okResult = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', okInit)
    expect(okResult?.headers).toBeTruthy()
    expect(getClientProofAuditCounters()).toEqual({ injected: 1, failed: 0, replayRetried: 0, blocked: 0 })

    invokeMock.mockRejectedValueOnce(new Error('secure store unavailable'))
    const degradedInit: RequestInit = { method: 'GET', headers: { Authorization: 'Bearer x' } }
    const degraded = await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', degradedInit)
    expect(degraded).toBe(degradedInit)
    expect(getClientProofAuditCounters()).toEqual({ injected: 1, failed: 1, replayRetried: 0, blocked: 0 })
  })

  it('counts blocked attempts when enforce mode cannot obtain proof', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockRejectedValue(new Error('secure store unavailable'))

    await expect(
      applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
        method: 'GET',
        headers: { Authorization: 'Bearer x' }
      })
    ).rejects.toBeInstanceOf(ClientProofError)
    expect(getClientProofAuditCounters()).toEqual({ injected: 0, failed: 1, replayRetried: 0, blocked: 1 })
  })

  it('logs only the failure reason enum in audit mode and never raw details', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    stubTauriWindow()
    const sensitiveDetail = 'RAW-PROOF-MATERIAL-SHOULD-NOT-BE-LOGGED'
    invokeMock.mockRejectedValueOnce(new Error(sensitiveDetail))

    await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer x' }
    })

    expect(warnMock).toHaveBeenCalledTimes(1)
    const message = String(warnMock.mock.calls[0]?.[0] ?? '')
    expect(message).toContain('reason=sign_failed')
    expect(message).not.toContain(sensitiveDetail)
  })

  it('returns defensive copies of audit counters and resets them', async () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    stubTauriWindow()
    invokeMock.mockResolvedValue(SIGNED_HEADERS)
    await applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer x' }
    })

    const snapshot = getClientProofAuditCounters()
    expect(snapshot.injected).toBe(1)
    snapshot.injected = 99
    expect(getClientProofAuditCounters().injected).toBe(1)

    resetClientProofAuditCounters()
    expect(getClientProofAuditCounters()).toEqual({ injected: 0, failed: 0, replayRetried: 0, blocked: 0 })
  })

  it('keeps private keys out of frontend proof code and only allows public signing IPC', () => {
    const repoRoot = resolve(__dirname, '../../../../..')
    const proofSources = [
      ...listSourceFiles(resolve(__dirname, '..')),
      resolve(repoRoot, 'src/bootstrap/clientProofGate.ts')
    ]
    expect(proofSources.length).toBeGreaterThanOrEqual(3)

    const allowedProofCommands = new Set<string>()
    for (const file of proofSources) {
      const source = readFileSync(file, 'utf8')
      expect(source, file).not.toMatch(/private[_-]?key/i)
      expect(source, file).not.toMatch(/["']d["']\s*:/)
      for (const match of source.matchAll(/invoke(?:<[^>]*>)?\(\s*['"]([^'"]+)['"]/g)) {
        allowedProofCommands.add(match[1])
      }
    }
    expect([...allowedProofCommands].sort()).toEqual([
      'get_client_device_identity',
      'reset_client_device_identity',
      'sign_client_proof'
    ])

    const allFrontendSources = listSourceFiles(resolve(repoRoot, 'src'))
    const privateKeyIpcCommands: string[] = []
    for (const file of allFrontendSources) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/invoke(?:<[^>]*>)?\(\s*['"]([^'"]+)['"]/g)) {
        if (/private|secret[_-]?key|key[_-]?material|export.*key/i.test(match[1])) {
          privateKeyIpcCommands.push(`${file}:${match[1]}`)
        }
      }
    }
    expect(privateKeyIpcCommands).toEqual([])
  })
})
