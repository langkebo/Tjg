/**
 * contract-smoke.mjs 辅助逻辑自测（不依赖 staging 服务）。
 *
 * 覆盖：--proof-mode / --env-tier 参数解析、默认拒绝非本地/非测试目标与 prod 档位、
 * 签名头集合与顺序、共享 fixture 的 canonical JWK / key_id / 签名载荷一致性、
 * proof 签名 64 字节 r||s、结构化报告与脱敏、flows 提取、错误码契约比对。
 */
import { createPublicKey, verify as verifySignature } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  assertTargetAllowed,
  buildSigningInput,
  buildSmokeReport,
  canonicalizePublicJwk,
  createClientProofSigner,
  deriveKeyId,
  extractLoginFlowTypes,
  extractRegistrationFlows,
  parseSmokeArgs,
  redactSmokeText,
  resolveEnvTier,
  sanitizeSmokeValue,
  sha256Hex,
  summarizeErrorCodeSamples,
  summarizeResults
} from '../../scripts/integration/contract-smoke.mjs'
import proofFixture from '../../src/services/matrix/network/__tests__/fixtures/tjg-client-proof-v1-vectors.json'

const fixture = proofFixture as unknown as {
  test_key: {
    public_key_jwk: { crv: string; kty: string; x: string; y: string }
    canonical_public_jwk: string
    key_id: string
  }
  vectors: Array<{
    name: string
    signing_input: string
    payload: {
      install_id: string
      key_id: string
      ts: number
      nonce: string
      method: string
      path: string
      token_hash: string
    }
  }>
}

describe('contract-smoke proof helpers', () => {
  it('parses --proof-mode and rejects unknown modes', () => {
    expect(parseSmokeArgs([])).toMatchObject({ proofMode: 'off', allowNonLocal: false, help: false })
    expect(parseSmokeArgs(['--proof-mode=audit'])).toMatchObject({ proofMode: 'audit' })
    expect(parseSmokeArgs(['--proof-mode', 'enforce', '--allow-non-local'])).toMatchObject({
      proofMode: 'enforce',
      allowNonLocal: true
    })
    expect(() => parseSmokeArgs(['--proof-mode=production'])).toThrow(/proof-mode/)
  })

  it('rejects unknown arguments instead of silently falling back to off', () => {
    expect(() => parseSmokeArgs(['--proof-mde=enforce'])).toThrow(/未知参数/)
    expect(() => parseSmokeArgs(['--unknown'])).toThrow(/未知参数/)
    expect(() => parseSmokeArgs(['--proof-mode=audit', '--allow-non-local', 'extra'])).toThrow(/未知参数/)
  })

  it('refuses non-local targets by default and allows explicit override', () => {
    expect(() => assertTargetAllowed('https://matrix.example.com')).toThrow(/非本地|生产/)
    expect(() => assertTargetAllowed('https://matrix.test')).not.toThrow()
    expect(() => assertTargetAllowed('http://127.0.0.1:8008')).not.toThrow()
    expect(() => assertTargetAllowed('http://localhost:8008')).not.toThrow()
    expect(() => assertTargetAllowed('https://matrix.example.com', { allowNonLocal: true })).not.toThrow()
  })

  it('matches the shared fixture canonical JWK and key_id derivation', () => {
    const canonical = canonicalizePublicJwk(fixture.test_key.public_key_jwk)
    expect(canonical).toBe(fixture.test_key.canonical_public_jwk)
    expect(deriveKeyId(canonical)).toBe(fixture.test_key.key_id)
  })

  it('matches the shared fixture signing payload concatenation', () => {
    for (const vector of fixture.vectors) {
      const signingInput = buildSigningInput({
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

  it('emits ordered proof headers with verifiable 64-byte signatures', () => {
    const signer = createClientProofSigner({
      installId: 'install-smoke',
      now: () => 1790000009999,
      nonceGenerator: () => 'smoke-nonce-00000001'
    })
    const path = '/_matrix/client/v3/sync?timeout=30000'
    const headers = signer.headersFor({
      method: 'GET',
      path,
      token: 'access-token',
      includePublicKey: true
    }) as Record<string, string>

    expect(Object.keys(headers)).toEqual([
      'X-Tjg-Proof-Version',
      'X-Tjg-Install-Id',
      'X-Tjg-Key-Id',
      'X-Tjg-Timestamp',
      'X-Tjg-Nonce',
      'X-Tjg-Token-Hash',
      'X-Tjg-Proof',
      'X-Tjg-Public-Key'
    ])
    expect(headers['X-Tjg-Proof-Version']).toBe('1')
    expect(headers['X-Tjg-Install-Id']).toBe('install-smoke')
    expect(headers['X-Tjg-Key-Id']).toBe(signer.keyId)
    expect(headers['X-Tjg-Timestamp']).toBe('1790000009999')
    expect(headers['X-Tjg-Nonce']).toBe('smoke-nonce-00000001')
    expect(headers['X-Tjg-Token-Hash']).toBe(sha256Hex('access-token'))
    expect(headers['X-Tjg-Public-Key']).toBe(signer.publicKey)

    const parts = headers['X-Tjg-Proof'].split('.')
    expect(parts).toHaveLength(3)
    expect(parts[0]).toBe('v1')
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
    expect(payload).toEqual({
      install_id: 'install-smoke',
      key_id: signer.keyId,
      ts: 1790000009999,
      nonce: 'smoke-nonce-00000001',
      method: 'GET',
      path,
      token_hash: sha256Hex('access-token')
    })
    const signature = Buffer.from(parts[2], 'base64url')
    expect(signature).toHaveLength(64)

    const signingInput = buildSigningInput({
      installId: 'install-smoke',
      keyId: signer.keyId,
      timestamp: 1790000009999,
      nonce: 'smoke-nonce-00000001',
      method: 'GET',
      path,
      tokenHash: sha256Hex('access-token')
    })
    const valid = verifySignature(
      'sha256',
      Buffer.from(signingInput, 'utf8'),
      { key: createPublicKey({ key: signer.publicKeyJwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      signature
    )
    expect(valid).toBe(true)
  })

  it('omits the public key header when not requested and hashes absent tokens as anonymous', () => {
    const signer = createClientProofSigner({
      installId: 'install-smoke',
      now: () => 1790000010000,
      nonceGenerator: () => 'smoke-nonce-00000002'
    })
    const headers = signer.headersFor({
      method: 'POST',
      path: '/_matrix/client/v3/register',
      token: null,
      includePublicKey: false
    }) as Record<string, string>

    expect(headers['X-Tjg-Public-Key']).toBeUndefined()
    expect(headers['X-Tjg-Token-Hash']).toBe('anonymous')
    expect(Object.keys(headers)).toEqual([
      'X-Tjg-Proof-Version',
      'X-Tjg-Install-Id',
      'X-Tjg-Key-Id',
      'X-Tjg-Timestamp',
      'X-Tjg-Nonce',
      'X-Tjg-Token-Hash',
      'X-Tjg-Proof'
    ])
  })
})

describe('contract-smoke env tier and structured report helpers', () => {
  it('parses and resolves --env-tier against VITE_HULA_ENV with prod refusal', () => {
    expect(parseSmokeArgs(['--env-tier=staging'])).toMatchObject({ envTier: 'staging' })
    expect(parseSmokeArgs(['--env-tier', 'qa'])).toMatchObject({ envTier: 'qa' })
    expect(() => parseSmokeArgs(['--env-tier=production'])).toThrow(/env-tier/)
    expect(() => parseSmokeArgs(['--env-tier'])).toThrow(/env-tier/)

    expect(resolveEnvTier(undefined, '')).toBe('dev-local')
    expect(resolveEnvTier(undefined, 'staging')).toBe('staging')
    expect(resolveEnvTier('qa', 'staging')).toBe('qa')
    expect(() => resolveEnvTier(undefined, 'bogus')).toThrow(/环境档位/)

    expect(() => assertTargetAllowed('http://localhost:8008', { envTier: 'prod' })).toThrow(/prod/)
    expect(() =>
      assertTargetAllowed('https://matrix.example.com', { allowNonLocal: true, envTier: 'staging' })
    ).not.toThrow()
  })

  it('redacts tokens, proofs and sensitive keys from text and reports', () => {
    expect(redactSmokeText('Authorization: Bearer secret-token-value')).toBe('Authorization: Bearer [REDACTED]')
    expect(redactSmokeText('access_token=en_abcdefgh12345678')).toContain('[REDACTED]')
    expect(redactSmokeText('X-Tjg-Proof: v1.eyJh.eyJz')).not.toContain('eyJh')

    const sanitized = sanitizeSmokeValue({
      access_token: 'syt_abcdefghijklmnopqrstuvwxyz',
      refresh_token: 'refresh-secret-value',
      proof: 'v1.payload.signature',
      'X-Tjg-Proof': 'v1.abc.def',
      nested: { password: 'pw-value', note: 'Bearer abc.def', safe: 'ok' }
    }) as Record<string, unknown>
    expect(sanitized.access_token).toBe('[REDACTED]')
    expect(sanitized.refresh_token).toBe('[REDACTED]')
    expect(sanitized.proof).toBe('[REDACTED]')
    expect(sanitized['X-Tjg-Proof']).toBe('[REDACTED]')
    expect((sanitized.nested as Record<string, unknown>).password).toBe('[REDACTED]')
    expect((sanitized.nested as Record<string, unknown>).note).toBe('Bearer [REDACTED]')
    expect((sanitized.nested as Record<string, unknown>).safe).toBe('ok')
    const serialized = JSON.stringify(sanitized)
    expect(serialized).not.toContain('syt_')
    expect(serialized).not.toContain('refresh-secret-value')
    expect(serialized).not.toContain('v1.payload.signature')
  })

  it('strips URL userinfo from redacted text such as error messages and baseUrl', () => {
    expect(redactSmokeText('request to https://alice:s3cret@matrix.test/_matrix failed')).toBe(
      'request to https://matrix.test/_matrix failed'
    )
    expect(redactSmokeText('https://token-only@example.com/path')).toBe('https://example.com/path')
    expect(redactSmokeText('leave file:///tmp/out and mailto:ops@example.com untouched')).toBe(
      'leave file:///tmp/out and mailto:ops@example.com untouched'
    )

    const report = buildSmokeReport({
      baseUrl: 'https://alice:s3cret@matrix.test',
      runId: 'run-1',
      envTier: 'dev-local',
      proofMode: 'off'
    }) as Record<string, unknown>
    expect(report.baseUrl).toBe('https://matrix.test')
  })

  it('extracts login flow types and registration UIA flows', () => {
    expect(
      extractLoginFlowTypes({
        flows: [{ type: 'm.login.password' }, { type: 'm.login.token' }, { type: 'm.login.password' }, {}]
      })
    ).toEqual(['m.login.password', 'm.login.token'])
    expect(extractLoginFlowTypes(null)).toEqual([])

    expect(
      extractRegistrationFlows({
        flows: [
          { stages: ['m.login.dummy'] },
          { type: 'm.login.recaptcha', stages: ['m.login.recaptcha', 1] },
          { stages: 'bad' }
        ]
      })
    ).toEqual([{ stages: ['m.login.dummy'] }, { type: 'm.login.recaptcha', stages: ['m.login.recaptcha'] }])
    expect(extractRegistrationFlows({})).toEqual([])
  })

  it('summarizes results and checks error-code samples against the contract', () => {
    expect(
      summarizeResults([
        { pass: true, severity: 'high' },
        { pass: false, severity: 'high' },
        { pass: false, severity: 'medium', knownIssue: 'BE-3' }
      ])
    ).toEqual({ total: 3, passed: 1, failed: 1, knownIssues: 1, highFailed: 1 })

    const summary = summarizeErrorCodeSamples(
      [
        { label: 'whoami', status: 401, errcode: 'M_MISSING_TOKEN' },
        { label: 'unknown', status: 418, errcode: 'M_TEAPOT' }
      ],
      ['M_MISSING_TOKEN', 'M_FORBIDDEN']
    ) as {
      samples: Array<{ inContract: boolean }>
      unknownObserved: string[]
    }
    expect(summary.samples[0]?.inContract).toBe(true)
    expect(summary.samples[1]?.inContract).toBe(false)
    expect(summary.unknownObserved).toEqual(['M_TEAPOT'])
  })

  it('builds a structured, redacted smoke report', () => {
    const report = buildSmokeReport({
      baseUrl: 'http://127.0.0.1:8008',
      runId: 'run-1',
      envTier: 'staging',
      proofMode: 'audit',
      discovery: { versionsStatus: 200, versions: ['v1.1'], versionsUnstableFeatures: [], wellKnownStatus: 404 },
      capabilities: { status: 200, unstableFeatures: ['io.hula.friends'], friends: true, probed: true },
      authFlows: {
        login: { status: 200, flowTypes: ['m.login.password'] },
        register: { status: 401, flows: [{ stages: ['m.login.dummy'] }] }
      },
      clientProof: { mode: 'audit', bound: true, assertions: [{ name: 'whoami', severity: 'high', pass: true }] },
      errorCodeSamples: [{ label: 'whoami', status: 401, errcode: 'M_MISSING_TOKEN', inContract: true }],
      contract: { source: 'tests/fixtures/backend-matrix-errors.json', errcodeCount: 20, unknownObserved: [] },
      results: [{ pass: true, severity: 'high', name: 'ok', actual: { access_token: 'syt_secretsecretsecret' } }],
      generatedAt: '2026-12-27T00:00:00.000Z'
    }) as unknown as {
      envTier: string
      proofMode: string
      generatedAt: string
      summary: Record<string, number>
      discovery: { versions: string[] }
      capabilities: { friends: boolean }
      authFlows: { login: { flowTypes: string[] }; register: { flows: unknown[] } }
      clientProof: { assertions: unknown[] }
      errorCodeSamples: unknown[]
      contract: { unknownObserved: string[] }
    }

    expect(report.envTier).toBe('staging')
    expect(report.proofMode).toBe('audit')
    expect(report.generatedAt).toBe('2026-12-27T00:00:00.000Z')
    expect(report.summary).toEqual({ total: 1, passed: 1, failed: 0, knownIssues: 0, highFailed: 0 })
    expect(report.discovery.versions).toEqual(['v1.1'])
    expect(report.capabilities.friends).toBe(true)
    expect(report.authFlows.login.flowTypes).toEqual(['m.login.password'])
    expect(report.authFlows.register.flows).toEqual([{ stages: ['m.login.dummy'] }])
    expect(report.clientProof.assertions).toHaveLength(1)
    expect(report.errorCodeSamples).toHaveLength(1)
    expect(report.contract.unknownObserved).toEqual([])
    const serialized = JSON.stringify(report)
    expect(serialized).not.toContain('syt_secretsecretsecret')
    expect(serialized).toContain('[REDACTED]')
  })
})
