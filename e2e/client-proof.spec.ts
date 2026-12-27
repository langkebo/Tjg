/**
 * 路由集: both
 *
 * 客户端访问 Proof（TJG-Client-Proof v1）桌面端 / 移动端 E2E。
 *
 * 运行在独立的 `desktop-proof` / `mobile-proof` 项目（5212 / 5213，dev server 以
 * `VITE_CLIENT_PROOF_MODE=enforce` 启动），不污染常规 mock-auth E2E。
 * 浏览器内真实执行 `clientAuthProof.ts` / `runtimeFetch.ts` 模块，通过 Tauri shim
 * 用共享 fixture 私钥走 WebCrypto P-256 签名，验证：
 * - 一次性 Header（nonce/timestamp 每次不同；重放后重签重试）；
 * - 匿名首次安装绑定携带公钥；access / refresh 使用对应 token hash；
 * - 设备吊销触发统一登出事件；
 * - 携带 X-Tjg-Attestation 时签名原文追加第 9 行 sha256_hex(attestation.trim()) 并发送该头，
 *   未携带时保持 8 行兼容；
 * - 应用证明不足 / 拒绝类错误按“要求更新/拒绝”返回调用方并广播明确升级提示；
 * - enforce 下签名失败阻止未签名请求。
 *
 * 证据：`src/services/matrix/network/__tests__/fixtures/tjg-client-proof-v1-vectors.json`
 * 与 `synapse-rust/docs/contracts/tjg-client-proof-v1.md` 为同一份契约 fixture。
 */
import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'

interface ProofFixture {
  contract: string
  test_key: {
    private_key_jwk: Record<string, unknown>
    public_key_jwk: Record<string, unknown>
    canonical_public_jwk: string
    key_id: string
  }
}

interface CapturedRequest {
  method: string
  url: string
  headers: Array<[string, string]>
}

const fixture = JSON.parse(
  readFileSync(
    join(process.cwd(), 'src/services/matrix/network/__tests__/fixtures/tjg-client-proof-v1-vectors.json'),
    'utf8'
  )
) as ProofFixture

const INSTALL_ID = 'install-e2e-proof-v1'

const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')

const lowerHeaders = (headers: Record<string, string>): Record<string, string> => {
  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) normalized[key.toLowerCase()] = value
  return normalized
}

const decodeBase64Url = (value: string): string => Buffer.from(value, 'base64url').toString('utf8')

interface ExpectedProof {
  method: string
  path: string
  tokenHash: string
  expectPublicKey: boolean
  /** 期望携带的 `X-Tjg-Attestation` 原文（按 trim 后比较）；缺省表示不应携带。 */
  attestation?: string | null
}

/** 在 Node 侧按契约文档重算签名原文并用 fixture 公钥验签。 */
const assertValidProofHeaders = (rawHeaders: Record<string, string>, expected: ExpectedProof): void => {
  const headers = lowerHeaders(rawHeaders)
  expect(headers['x-tjg-proof-version']).toBe('1')
  expect(headers['x-tjg-install-id']).toBe(INSTALL_ID)
  expect(headers['x-tjg-key-id']).toBe(fixture.test_key.key_id)
  expect(headers['x-tjg-token-hash']).toBe(expected.tokenHash)
  if (expected.expectPublicKey) {
    expect(headers['x-tjg-public-key']).toBe(fixture.test_key.canonical_public_jwk)
  } else {
    expect(headers['x-tjg-public-key']).toBeUndefined()
  }
  const expectedAttestation = expected.attestation?.trim() || null
  if (expectedAttestation) {
    expect(headers['x-tjg-attestation']).toBe(expectedAttestation)
  } else {
    expect(headers['x-tjg-attestation']).toBeUndefined()
  }

  const proof = headers['x-tjg-proof']
  expect(proof).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  const [version, payloadB64, signatureB64] = proof.split('.')
  expect(version).toBe('v1')
  const payload = JSON.parse(decodeBase64Url(payloadB64)) as Record<string, unknown>
  expect(payload).toMatchObject({
    install_id: INSTALL_ID,
    key_id: fixture.test_key.key_id,
    method: expected.method.toUpperCase(),
    path: expected.path,
    token_hash: expected.tokenHash,
    ts: Number(headers['x-tjg-timestamp']),
    nonce: headers['x-tjg-nonce']
  })

  const signingLines = [
    'v1',
    INSTALL_ID,
    fixture.test_key.key_id,
    headers['x-tjg-timestamp'],
    headers['x-tjg-nonce'],
    expected.method.toUpperCase(),
    expected.path,
    expected.tokenHash
  ]
  // 契约：携带非空 X-Tjg-Attestation 时签名原文追加第 9 行 sha256_hex(attestation.trim())
  if (expectedAttestation) {
    signingLines.push(sha256Hex(expectedAttestation))
  }
  const signingInput = signingLines.join('\n')
  const publicKey = createPublicKey({ key: fixture.test_key.public_key_jwk, format: 'jwk' })
  const verified = verify(
    'sha256',
    Buffer.from(signingInput, 'utf8'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signatureB64, 'base64url')
  )
  expect(verified, 'signature must verify with shared contract fixture key').toBe(true)
}

/**
 * 注入 Tauri shim：`sign_client_proof` 用共享 fixture 私钥在浏览器 WebCrypto 里真实签名；
 * `plugin:http|fetch*` 把请求记录到 window.__e2eProof.captured 并按队列返回 Mock 响应。
 */
const installProofRuntime = async (page: Page): Promise<void> => {
  await page.addInitScript(
    ({ privateJwk, canonicalPublicJwk, keyId, installId }) => {
      const toBase64Url = (bytes: Uint8Array): string => {
        let binary = ''
        for (const byte of bytes) binary += String.fromCharCode(byte)
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      }
      const sha256Hex = async (value: string): Promise<string> => {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
        return Array.from(new Uint8Array(digest))
          .map((byte) => byte.toString(16).padStart(2, '0'))
          .join('')
      }
      interface ProofState {
        captured: Array<{ method: string; url: string; headers: Array<[string, string]> }>
        responses: Array<{ status: number; body: unknown }>
        byResponseRid: Map<number, { response: { status: number; body: unknown }; bodyEmitted: boolean }>
        nextRid: number
        failSign: boolean
        attestation: string | null
      }
      const state: ProofState = {
        captured: [],
        responses: [],
        byResponseRid: new Map(),
        nextRid: 1,
        failSign: false,
        attestation: null
      }
      ;(window as unknown as { __e2eProof: ProofState }).__e2eProof = state

      const internals = ((
        window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }
      ).__TAURI_INTERNALS__ ??= {}) as Record<string, unknown>
      internals.metadata = {
        currentWindow: { label: 'main' },
        currentWebview: { windowLabel: 'main', label: 'main' }
      }
      internals.transformCallback = () => 1
      internals.unregisterCallback = () => {}
      internals.callbacks = new Map()
      internals.convertFileSrc = (path: string) => path
      internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'is_app_state_ready') return true
        if (cmd === 'plugin:event|listen') return (args as { handler?: number } | undefined)?.handler ?? 0
        if (cmd.startsWith('plugin:event|')) return null
        if (cmd === 'get_client_device_identity') {
          return { installId, keyId, publicKey: canonicalPublicJwk, algorithm: 'ES256', proofVersion: '1' }
        }
        if (cmd === 'sign_client_proof') {
          if (state.failSign) throw new Error('device key store unavailable')
          const input = args as { method: string; path: string; token: string | null; includePublicKey: boolean }
          const timestamp = Date.now()
          const nonceBytes = crypto.getRandomValues(new Uint8Array(16))
          const nonce = toBase64Url(nonceBytes)
          const method = input.method.toUpperCase()
          const tokenHash = input.token && input.token.length > 0 ? await sha256Hex(input.token) : 'anonymous'
          const attestation = state.attestation?.trim() || null
          let signingInput = `v1\n${installId}\n${keyId}\n${timestamp}\n${nonce}\n${method}\n${input.path}\n${tokenHash}`
          if (attestation) {
            signingInput += `\n${await sha256Hex(attestation)}`
          }
          const key = await crypto.subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
            'sign'
          ])
          const signature = await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            key,
            new TextEncoder().encode(signingInput)
          )
          const payload = JSON.stringify({
            install_id: installId,
            key_id: keyId,
            ts: timestamp,
            nonce,
            method,
            path: input.path,
            token_hash: tokenHash
          })
          const proof = `v1.${toBase64Url(new TextEncoder().encode(payload))}.${toBase64Url(new Uint8Array(signature))}`
          return {
            proofVersion: '1',
            installId,
            keyId,
            timestamp: String(timestamp),
            nonce,
            tokenHash,
            proof,
            publicKey: input.includePublicKey ? canonicalPublicJwk : null,
            attestation
          }
        }
        if (cmd === 'plugin:http|fetch') {
          const config = (args as { clientConfig: { method: string; url: string; headers: Array<[string, string]> } })
            .clientConfig
          const rid = state.nextRid++
          state.captured.push({ method: config.method, url: config.url, headers: config.headers })
          state.byResponseRid.set(rid, {
            response: state.responses.shift() ?? { status: 200, body: {} },
            bodyEmitted: false
          })
          return rid
        }
        if (cmd === 'plugin:http|fetch_send') {
          const rid = (args as { rid: number }).rid
          const entry = state.byResponseRid.get(rid)
          return {
            status: entry?.response.status ?? 200,
            statusText: '',
            url: state.captured[state.captured.length - 1]?.url ?? '',
            headers: [['content-type', 'application/json']],
            rid
          }
        }
        if (cmd === 'plugin:http|fetch_read_body') {
          const rid = (args as { rid: number }).rid
          const entry = state.byResponseRid.get(rid)
          if (!entry) return [1]
          if (entry.bodyEmitted) return [1]
          entry.bodyEmitted = true
          const bytes = Array.from(new TextEncoder().encode(JSON.stringify(entry.response.body ?? {})))
          return [...bytes, 0]
        }
        if (cmd.startsWith('plugin:http|')) return null
        return null
      }
    },
    {
      privateJwk: fixture.test_key.private_key_jwk,
      canonicalPublicJwk: fixture.test_key.canonical_public_jwk,
      keyId: fixture.test_key.key_id,
      installId: INSTALL_ID
    }
  )
}

const openProofRuntimePage = async (page: Page): Promise<void> => {
  await installProofRuntime(page)
  // 同源轻量页面：不启动应用壳，只提供 Vite dev server 的同源模块环境。
  await page.goto('/src/utils/appVersion.ts')
  const mode = await page.evaluate(async () => {
    const mod = (await import('/src/services/matrix/network/clientAuthProof.ts')) as {
      getClientProofMode: () => string
    }
    return mod.getClientProofMode()
  })
  expect(mode, 'proof E2E dev server must run with VITE_CLIENT_PROOF_MODE=enforce').toBe('enforce')
}

test.describe('TJG-Client-Proof v1 E2E', () => {
  test('一次性 Header：匿名首次绑定携带公钥且 nonce/timestamp 每次不同', async ({ page }) => {
    await openProofRuntimePage(page)
    const headersPair = await page.evaluate(async () => {
      const mod = (await import('/src/services/matrix/network/clientAuthProof.ts')) as {
        applyClientProofHeaders: (url: string, init?: RequestInit) => Promise<RequestInit | undefined>
      }
      const make = async (): Promise<Record<string, string>> => {
        const init = await mod.applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        })
        return init?.headers as Record<string, string>
      }
      return { first: await make(), second: await make() }
    })
    assertValidProofHeaders(headersPair.first, {
      method: 'POST',
      path: '/_matrix/client/v3/login',
      tokenHash: 'anonymous',
      expectPublicKey: true
    })
    assertValidProofHeaders(headersPair.second, {
      method: 'POST',
      path: '/_matrix/client/v3/login',
      tokenHash: 'anonymous',
      expectPublicKey: true
    })
    const first = lowerHeaders(headersPair.first)
    const second = lowerHeaders(headersPair.second)
    expect(first['x-tjg-nonce']).not.toBe(second['x-tjg-nonce'])
    expect(first['x-tjg-timestamp']).not.toBe(second['x-tjg-timestamp'])
  })

  test('刷新与已认证请求：按 token_hash 绑定并保留 path+query', async ({ page }) => {
    await openProofRuntimePage(page)
    const accessToken = 'access-token-e2e'
    const refreshToken = 'refresh-token-e2e'
    const captured = await page.evaluate(
      async ({ accessToken, refreshToken }) => {
        const mod = (await import('/src/services/matrix/network/clientAuthProof.ts')) as {
          applyClientProofHeaders: (url: string, init?: RequestInit) => Promise<RequestInit | undefined>
        }
        const refreshInit = await mod.applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: refreshToken })
        })
        const accessInit = await mod.applyClientProofHeaders(
          'http://localhost:8008/_matrix/client/v3/sync?timeout=30000&since=s1',
          { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } }
        )
        return {
          refresh: refreshInit?.headers as Record<string, string>,
          access: accessInit?.headers as Record<string, string>
        }
      },
      { accessToken, refreshToken }
    )
    assertValidProofHeaders(captured.refresh, {
      method: 'POST',
      path: '/_matrix/client/v3/refresh',
      tokenHash: sha256Hex(refreshToken),
      expectPublicKey: false
    })
    assertValidProofHeaders(captured.access, {
      method: 'GET',
      path: '/_matrix/client/v3/sync?timeout=30000&since=s1',
      tokenHash: sha256Hex(accessToken),
      expectPublicKey: false
    })
  })

  test('重放后重新签名重试且每次使用新 nonce', async ({ page }) => {
    await openProofRuntimePage(page)
    const accessToken = 'access-token-replay'
    const result = await page.evaluate(async (accessToken) => {
      const { getRuntimeAwareFetch } = (await import('/src/services/matrix/network/runtimeFetch.ts')) as {
        getRuntimeAwareFetch: () => typeof globalThis.fetch
      }
      const state = (window as unknown as { __e2eProof: { captured: unknown[]; responses: unknown[] } }).__e2eProof
      state.responses.push(
        { status: 403, body: { errcode: 'M_CLIENT_PROOF_REQUIRED', error: 'nonce replay' } },
        { status: 200, body: { next_batch: 's2' } }
      )
      const runtimeFetch = getRuntimeAwareFetch()
      const response = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync?timeout=30000', {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` }
      })
      return { status: response.status, captured: state.captured as CapturedRequest[] }
    }, accessToken)
    expect(result.status).toBe(200)
    expect(result.captured).toHaveLength(2)
    const [first, second] = result.captured
    const headers = (item: CapturedRequest): Record<string, string> => {
      const normalized: Record<string, string> = {}
      for (const [key, value] of item.headers) normalized[key.toLowerCase()] = value
      return normalized
    }
    const firstHeaders = headers(first)
    const secondHeaders = headers(second)
    expect(firstHeaders.authorization).toBe(`Bearer ${accessToken}`)
    assertValidProofHeaders(firstHeaders, {
      method: 'GET',
      path: '/_matrix/client/v3/sync?timeout=30000',
      tokenHash: sha256Hex(accessToken),
      expectPublicKey: false
    })
    assertValidProofHeaders(secondHeaders, {
      method: 'GET',
      path: '/_matrix/client/v3/sync?timeout=30000',
      tokenHash: sha256Hex(accessToken),
      expectPublicKey: false
    })
    expect(secondHeaders['x-tjg-nonce']).not.toBe(firstHeaders['x-tjg-nonce'])
  })

  test('携带应用证明时签名原文追加第 9 行摘要并发送 X-Tjg-Attestation', async ({ page }) => {
    await openProofRuntimePage(page)
    const attestation = 'e2e-platform-attestation-token'
    const captured = await page.evaluate(async (attestation) => {
      const state = (window as unknown as { __e2eProof: { attestation: string | null } }).__e2eProof
      state.attestation = `  ${attestation}  `
      const mod = (await import('/src/services/matrix/network/clientAuthProof.ts')) as {
        applyClientProofHeaders: (url: string, init?: RequestInit) => Promise<RequestInit | undefined>
      }
      const init = await mod.applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync?timeout=30000', {
        method: 'GET',
        headers: { Authorization: 'Bearer access-token-attested' }
      })
      return init?.headers as Record<string, string>
    }, attestation)
    assertValidProofHeaders(captured, {
      method: 'GET',
      path: '/_matrix/client/v3/sync?timeout=30000',
      tokenHash: sha256Hex('access-token-attested'),
      expectPublicKey: false,
      attestation
    })
  })

  test('未携带应用证明时保持 8 行签名且不发送 X-Tjg-Attestation', async ({ page }) => {
    await openProofRuntimePage(page)
    const captured = await page.evaluate(async () => {
      const state = (window as unknown as { __e2eProof: { attestation: string | null } }).__e2eProof
      state.attestation = null
      const mod = (await import('/src/services/matrix/network/clientAuthProof.ts')) as {
        applyClientProofHeaders: (url: string, init?: RequestInit) => Promise<RequestInit | undefined>
      }
      const init = await mod.applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
        method: 'GET',
        headers: { Authorization: 'Bearer access-token-plain' }
      })
      return init?.headers as Record<string, string>
    })
    assertValidProofHeaders(captured, {
      method: 'GET',
      path: '/_matrix/client/v3/sync',
      tokenHash: sha256Hex('access-token-plain'),
      expectPublicKey: false,
      attestation: null
    })
  })

  test('设备吊销触发统一登出；应用证明不足广播明确升级提示且不登出', async ({ page }) => {
    await openProofRuntimePage(page)
    const result = await page.evaluate(async () => {
      const { getRuntimeAwareFetch } = (await import('/src/services/matrix/network/runtimeFetch.ts')) as {
        getRuntimeAwareFetch: () => typeof globalThis.fetch
      }
      const { __resetSessionInvalidNotifierForTests } = (await import(
        '/src/services/matrix/network/sessionInvalidNotifier.ts'
      )) as { __resetSessionInvalidNotifierForTests: () => void }
      const { useMitt } = (await import('/src/composables/common/useMitt.ts')) as {
        useMitt: {
          on: (event: string, handler: (payload: unknown) => void, options?: { global?: boolean }) => () => void
        }
      }
      const events: unknown[] = []
      const rejectedEvents: unknown[] = []
      const off = useMitt.on('sessionAuthInvalid', (payload) => events.push(payload), { global: true })
      const offRejected = useMitt.on('clientProofRejected', (payload) => rejectedEvents.push(payload), {
        global: true
      })
      const state = (window as unknown as { __e2eProof: { responses: unknown[] } }).__e2eProof
      const runtimeFetch = getRuntimeAwareFetch()

      __resetSessionInvalidNotifierForTests()
      state.responses.push({ status: 403, body: { errcode: 'M_CLIENT_REVOKED', error: 'revoked' } })
      const revoked = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
        method: 'GET',
        headers: { Authorization: 'Bearer access-token-revoked' }
      })
      const revokedEvents = [...events]

      __resetSessionInvalidNotifierForTests()
      events.length = 0
      state.responses.push({
        status: 403,
        body: { errcode: 'M_CLIENT_ATTESTATION_REQUIRED', error: 'update required' }
      })
      const attestation = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
        method: 'GET',
        headers: { Authorization: 'Bearer access-token-attestation' }
      })
      const attestationBody = (await attestation.json()) as { errcode?: string }
      const attestationEvents = [...events]
      const clientProofRejected = [...rejectedEvents]
      off()
      offRejected()
      return {
        revokedStatus: revoked.status,
        revokedEvents,
        attestationStatus: attestation.status,
        attestationErrcode: attestationBody.errcode,
        attestationEvents,
        clientProofRejected
      }
    })
    expect(result.revokedStatus).toBe(403)
    expect(result.revokedEvents).toEqual([{ accessToken: 'access-token-revoked', reason: 'M_CLIENT_REVOKED' }])
    expect(result.attestationStatus).toBe(403)
    expect(result.attestationErrcode).toBe('M_CLIENT_ATTESTATION_REQUIRED')
    expect(result.attestationEvents).toEqual([])
    expect(result.clientProofRejected).toEqual([
      {
        errcode: 'M_CLIENT_ATTESTATION_REQUIRED',
        url: 'http://localhost:8008/_matrix/client/v3/sync'
      }
    ])
  })

  test('enforce 下签名失败阻止发送未签名请求', async ({ page }) => {
    await openProofRuntimePage(page)
    const outcome = await page.evaluate(async () => {
      const state = (window as unknown as { __e2eProof: { failSign: boolean } }).__e2eProof
      state.failSign = true
      const mod = (await import('/src/services/matrix/network/clientAuthProof.ts')) as {
        applyClientProofHeaders: (url: string, init?: RequestInit) => Promise<RequestInit | undefined>
      }
      try {
        await mod.applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/sync', {
          method: 'GET',
          headers: { Authorization: 'Bearer access-token-fail' }
        })
        return { threw: false, reason: null }
      } catch (error) {
        const typed = error as { name?: string; reason?: string }
        return { threw: true, name: typed.name ?? null, reason: typed.reason ?? null }
      }
    })
    expect(outcome).toMatchObject({ threw: true, name: 'ClientProofError', reason: 'sign_failed' })
  })
})
