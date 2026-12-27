/**
 * contract-smoke.mjs 客户端 Proof 辅助逻辑自测（不依赖 staging 服务）。
 *
 * 覆盖：--proof-mode 参数解析、默认拒绝非本地/非测试目标、签名头集合与顺序、
 * 共享 fixture 的 canonical JWK / key_id / 签名载荷一致性、proof 签名 64 字节 r||s。
 */
import { createPublicKey, verify as verifySignature } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  assertTargetAllowed,
  buildSigningInput,
  canonicalizePublicJwk,
  createClientProofSigner,
  deriveKeyId,
  parseSmokeArgs,
  sha256Hex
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
