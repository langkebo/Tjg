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

interface CapabilityFile {
  permissions?: Array<string | { identifier?: string; allow?: Array<string | { url?: string }> }>
}

/** 从真实 capability 读取 http:default.allow，供 shim 模拟 tauri-plugin-http scope 校验。 */
const readHttpScopeAllowlist = (capabilityName: string): string[] => {
  const parsed = JSON.parse(
    readFileSync(join(process.cwd(), `src-tauri/capabilities/${capabilityName}.json`), 'utf8')
  ) as CapabilityFile
  const entries: string[] = []
  for (const permission of parsed.permissions ?? []) {
    if (typeof permission !== 'object' || permission.identifier !== 'http:default') continue
    for (const item of permission.allow ?? []) {
      const url = typeof item === 'string' ? item : item.url
      if (url) entries.push(url)
    }
  }
  return entries
}

const httpScopeAllowlist = readHttpScopeAllowlist('network')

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

interface ExpectedIdentity {
  installId: string
  keyId: string
  canonicalPublicJwk: string
  publicKeyJwk: Record<string, unknown>
}

const defaultIdentity: ExpectedIdentity = {
  installId: INSTALL_ID,
  keyId: fixture.test_key.key_id,
  canonicalPublicJwk: fixture.test_key.canonical_public_jwk,
  publicKeyJwk: fixture.test_key.public_key_jwk
}

const toExpectedIdentity = (raw: {
  installId: string
  keyId: string
  canonicalPublicJwk: string
}): ExpectedIdentity => ({
  installId: raw.installId,
  keyId: raw.keyId,
  canonicalPublicJwk: raw.canonicalPublicJwk,
  publicKeyJwk: JSON.parse(raw.canonicalPublicJwk) as Record<string, unknown>
})

interface ExpectedProof {
  method: string
  path: string
  tokenHash: string
  expectPublicKey: boolean
  /** 期望携带的 `X-Tjg-Attestation` 原文（按 trim 后比较）；缺省表示不应携带。 */
  attestation?: string | null
  /** 重置设备身份后使用新的 install/key 身份验签；缺省使用共享 fixture 身份。 */
  identity?: ExpectedIdentity
  /** 期望 `X-Tjg-Key-Backing` 取值；缺省表示不应携带。 */
  expectKeyBacking?: string | null
}

/** 在 Node 侧按契约文档重算签名原文并用对应公钥验签。 */
const assertValidProofHeaders = (rawHeaders: Record<string, string>, expected: ExpectedProof): void => {
  const identity = expected.identity ?? defaultIdentity
  const headers = lowerHeaders(rawHeaders)
  expect(headers['x-tjg-proof-version']).toBe('1')
  expect(headers['x-tjg-install-id']).toBe(identity.installId)
  expect(headers['x-tjg-key-id']).toBe(identity.keyId)
  expect(headers['x-tjg-token-hash']).toBe(expected.tokenHash)
  if (expected.expectPublicKey) {
    expect(headers['x-tjg-public-key']).toBe(identity.canonicalPublicJwk)
  } else {
    expect(headers['x-tjg-public-key']).toBeUndefined()
  }
  const expectedAttestation = expected.attestation?.trim() || null
  if (expectedAttestation) {
    expect(headers['x-tjg-attestation']).toBe(expectedAttestation)
  } else {
    expect(headers['x-tjg-attestation']).toBeUndefined()
  }
  if (expected.expectKeyBacking) {
    expect(headers['x-tjg-key-backing']).toBe(expected.expectKeyBacking)
  } else {
    expect(headers['x-tjg-key-backing']).toBeUndefined()
  }

  const proof = headers['x-tjg-proof']
  expect(proof).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  const [version, payloadB64, signatureB64] = proof.split('.')
  expect(version).toBe('v1')
  const payload = JSON.parse(decodeBase64Url(payloadB64)) as Record<string, unknown>
  expect(payload).toMatchObject({
    install_id: identity.installId,
    key_id: identity.keyId,
    method: expected.method.toUpperCase(),
    path: expected.path,
    token_hash: expected.tokenHash,
    ts: Number(headers['x-tjg-timestamp']),
    nonce: headers['x-tjg-nonce']
  })

  const signingLines = [
    'v1',
    identity.installId,
    identity.keyId,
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
  const publicKey = createPublicKey({ key: identity.publicKeyJwk, format: 'jwk' })
  const verified = verify(
    'sha256',
    Buffer.from(signingInput, 'utf8'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signatureB64, 'base64url')
  )
  expect(verified, 'signature must verify with expected identity public key').toBe(true)
}

/**
 * 注入 Tauri shim：`sign_client_proof` 用共享 fixture 私钥在浏览器 WebCrypto 里真实签名；
 * `plugin:http|fetch*` 把请求记录到 window.__e2eProof.captured 并按队列返回 Mock 响应。
 */
const installProofRuntime = async (page: Page): Promise<void> => {
  await page.addInitScript(
    ({ privateJwk, canonicalPublicJwk, keyId, installId, httpScopePatterns }) => {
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
      interface ProofIdentity {
        installId: string
        keyId: string
        canonicalPublicJwk: string
        privateJwk: Record<string, unknown>
      }
      interface ProofResponseSpec {
        status: number
        body: unknown
        headers?: Array<[string, string]>
        /** 直接作为响应体 UTF-8 文本返回（用于 SVG 等文本图片，避免 JSON 序列化包裹）。 */
        bodyText?: string
      }
      interface ProofState {
        captured: Array<{ method: string; url: string; headers: Array<[string, string]> }>
        responses: ProofResponseSpec[]
        byResponseRid: Map<number, { response: ProofResponseSpec; bodyEmitted: boolean }>
        nextRid: number
        failSign: boolean
        attestation: string | null
        backing: 'hardware' | 'software' | 'unknown'
        degraded: boolean
        identity: ProofIdentity
        resetCount: number
      }
      const state: ProofState = {
        captured: [],
        responses: [],
        byResponseRid: new Map(),
        nextRid: 1,
        failSign: false,
        attestation: null,
        backing: 'hardware',
        degraded: false,
        identity: {
          installId,
          keyId,
          canonicalPublicJwk,
          privateJwk: privateJwk as Record<string, unknown>
        },
        resetCount: 0
      }
      ;(window as unknown as { __e2eProof: ProofState }).__e2eProof = state

      /** 按 tauri-plugin-http URL scope 语义校验：支持 scheme 级通配 host 与 :** 端口通配。 */
      const isHttpScopeAllowed = (rawUrl: string): boolean => {
        let target: URL
        try {
          target = new URL(rawUrl)
        } catch {
          return false
        }
        const targetScheme = target.protocol.replace(/:$/, '').toLowerCase()
        const targetHost = target.hostname.toLowerCase()
        const targetPort = target.port
        return httpScopePatterns.some((pattern) => {
          const match = /^(https?):\/\/([^/]+)/i.exec(pattern)
          if (!match) return false
          if (match[1].toLowerCase() !== targetScheme) return false
          const authority = match[2]
          const colonIndex = authority.lastIndexOf(':')
          const hostPattern = (colonIndex >= 0 ? authority.slice(0, colonIndex) : authority).toLowerCase()
          const portPattern = colonIndex >= 0 ? authority.slice(colonIndex + 1) : null
          if (hostPattern !== '*' && hostPattern !== targetHost) return false
          if (!portPattern) return true
          if (portPattern === '**' || portPattern === '*') return true
          return targetPort === portPattern
        })
      }

      const identityView = () => ({
        installId: state.identity.installId,
        keyId: state.identity.keyId,
        publicKey: state.identity.canonicalPublicJwk,
        algorithm: 'ES256',
        proofVersion: '1',
        backing: state.backing,
        degraded: state.degraded
      })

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
          return identityView()
        }
        if (cmd === 'reset_client_device_identity') {
          const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
            'sign',
            'verify'
          ])) as CryptoKeyPair
          const exported = (await crypto.subtle.exportKey('jwk', keyPair.privateKey)) as Record<string, unknown>
          const canonical = `{"crv":"P-256","kty":"EC","x":"${String(exported.x)}","y":"${String(exported.y)}"}`
          const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
          const nextKeyId = toBase64Url(new Uint8Array(digest).slice(0, 16))
          state.resetCount += 1
          state.identity = {
            installId: `${installId}-reset-${state.resetCount}`,
            keyId: nextKeyId,
            canonicalPublicJwk: canonical,
            privateJwk: exported
          }
          return identityView()
        }
        if (cmd === 'sign_client_proof') {
          if (state.failSign) throw new Error('device key store unavailable')
          const input = args as {
            method: string
            path: string
            token: string | null
            includePublicKey: boolean
            timestampMs?: number
          }
          const timestamp = typeof input.timestampMs === 'number' ? input.timestampMs : Date.now()
          const nonceBytes = crypto.getRandomValues(new Uint8Array(16))
          const nonce = toBase64Url(nonceBytes)
          const method = input.method.toUpperCase()
          const tokenHash = input.token && input.token.length > 0 ? await sha256Hex(input.token) : 'anonymous'
          const attestation = state.attestation?.trim() || null
          const current = state.identity
          let signingInput = `v1\n${current.installId}\n${current.keyId}\n${timestamp}\n${nonce}\n${method}\n${input.path}\n${tokenHash}`
          if (attestation) {
            signingInput += `\n${await sha256Hex(attestation)}`
          }
          const key = await crypto.subtle.importKey(
            'jwk',
            current.privateJwk,
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['sign']
          )
          const signature = await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            key,
            new TextEncoder().encode(signingInput)
          )
          const payload = JSON.stringify({
            install_id: current.installId,
            key_id: current.keyId,
            ts: timestamp,
            nonce,
            method,
            path: input.path,
            token_hash: tokenHash
          })
          const proof = `v1.${toBase64Url(new TextEncoder().encode(payload))}.${toBase64Url(new Uint8Array(signature))}`
          return {
            proofVersion: '1',
            installId: current.installId,
            keyId: current.keyId,
            timestamp: String(timestamp),
            nonce,
            tokenHash,
            proof,
            publicKey: input.includePublicKey ? current.canonicalPublicJwk : null,
            attestation
          }
        }
        if (cmd === 'plugin:http|fetch') {
          const config = (args as { clientConfig: { method: string; url: string; headers: Array<[string, string]> } })
            .clientConfig
          if (!isHttpScopeAllowed(config.url)) {
            throw new Error(`url not allowed on the configured scope: ${config.url}`)
          }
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
            headers: entry?.response.headers ?? [['content-type', 'application/json']],
            rid
          }
        }
        if (cmd === 'plugin:http|fetch_read_body') {
          const rid = (args as { rid: number }).rid
          const entry = state.byResponseRid.get(rid)
          if (!entry) return [1]
          if (entry.bodyEmitted) return [1]
          entry.bodyEmitted = true
          const rawText = entry.response.bodyText ?? JSON.stringify(entry.response.body ?? {})
          const bytes = Array.from(new TextEncoder().encode(rawText))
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
      installId: INSTALL_ID,
      httpScopePatterns: httpScopeAllowlist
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

  test('访客探测按匿名语义签名，账号停用按已认证语义签名', async ({ page }) => {
    await openProofRuntimePage(page)
    const accessToken = 'access-token-deactivate'
    const result = await page.evaluate(async (accessToken) => {
      const mod = (await import('/src/services/matrix/network/clientAuthProof.ts')) as {
        applyClientProofHeaders: (url: string, init?: RequestInit) => Promise<RequestInit | undefined>
      }
      const guest = await mod.applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/account/guest', {
        method: 'GET'
      })
      const deactivate = await mod.applyClientProofHeaders(
        'http://localhost:8008/_matrix/client/v3/account/deactivate',
        { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` }, body: '{}' }
      )
      return {
        guest: guest?.headers as Record<string, string>,
        deactivate: deactivate?.headers as Record<string, string>
      }
    }, accessToken)
    assertValidProofHeaders(result.guest, {
      method: 'GET',
      path: '/_matrix/client/v3/account/guest',
      tokenHash: 'anonymous',
      expectPublicKey: true
    })
    assertValidProofHeaders(result.deactivate, {
      method: 'POST',
      path: '/_matrix/client/v3/account/deactivate',
      tokenHash: sha256Hex(accessToken),
      expectPublicKey: false
    })
  })

  test('设备密钥软件回退时持久化 backing/degraded 并在登录请求上报 X-Tjg-Key-Backing', async ({ page }) => {
    await openProofRuntimePage(page)
    const result = await page.evaluate(async () => {
      const state = (
        window as unknown as {
          __e2eProof: { backing: string; degraded: boolean }
        }
      ).__e2eProof
      state.backing = 'software'
      state.degraded = true
      localStorage.removeItem('tjg.client-proof.device-identity-health:v1')
      const mod = (await import('/src/services/matrix/network/clientAuthProof.ts')) as {
        reportClientDeviceIdentityHealth: () => Promise<{ backing?: string; degraded?: boolean } | null>
        applyClientProofHeaders: (url: string, init?: RequestInit) => Promise<RequestInit | undefined>
      }
      const identity = await mod.reportClientDeviceIdentityHealth()
      const persisted = localStorage.getItem('tjg.client-proof.device-identity-health:v1')
      const login = await mod.applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/login', {
        method: 'POST',
        body: '{}'
      })
      return { identity, persisted, headers: login?.headers as Record<string, string> }
    })
    expect(result.identity).toMatchObject({ backing: 'software', degraded: true })
    expect(JSON.parse(result.persisted ?? '{}')).toMatchObject({ backing: 'software', degraded: true })
    assertValidProofHeaders(result.headers, {
      method: 'POST',
      path: '/_matrix/client/v3/login',
      tokenHash: 'anonymous',
      expectPublicKey: true,
      expectKeyBacking: 'software'
    })
  })

  test('设备吊销后登出、重置设备身份并重新绑定新公钥', async ({ page }) => {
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
      const mod = (await import('/src/services/matrix/network/clientAuthProof.ts')) as {
        applyClientProofHeaders: (url: string, init?: RequestInit) => Promise<RequestInit | undefined>
        resetClientDeviceIdentity: () => Promise<{ installId: string; keyId: string; publicKey: string }>
      }
      const state = (
        window as unknown as {
          __e2eProof: {
            responses: Array<{ status: number; body: unknown }>
            identity: { installId: string; keyId: string; canonicalPublicJwk: string }
          }
        }
      ).__e2eProof
      const events: unknown[] = []
      const off = useMitt.on('sessionAuthInvalid', (payload) => events.push(payload), { global: true })
      __resetSessionInvalidNotifierForTests()
      state.responses.push({ status: 403, body: { errcode: 'M_CLIENT_REVOKED', error: 'revoked' } })
      const runtimeFetch = getRuntimeAwareFetch()
      const revoked = await runtimeFetch('http://localhost:8008/_matrix/client/v3/sync', {
        method: 'GET',
        headers: { Authorization: 'Bearer access-token-revoked-e2e' }
      })
      const previousIdentity = { ...state.identity }
      await mod.resetClientDeviceIdentity()
      const rebound = await mod.applyClientProofHeaders('http://localhost:8008/_matrix/client/v3/login', {
        method: 'POST',
        body: '{}'
      })
      off()
      return {
        revokedStatus: revoked.status,
        events,
        previousInstallId: previousIdentity.installId,
        previousKeyId: previousIdentity.keyId,
        nextIdentity: {
          installId: state.identity.installId,
          keyId: state.identity.keyId,
          canonicalPublicJwk: state.identity.canonicalPublicJwk
        },
        rebound: rebound?.headers as Record<string, string>
      }
    })
    expect(result.revokedStatus).toBe(403)
    expect(result.events).toEqual([{ accessToken: 'access-token-revoked-e2e', reason: 'M_CLIENT_REVOKED' }])
    expect(result.nextIdentity.installId).not.toBe(result.previousInstallId)
    expect(result.nextIdentity.keyId).not.toBe(result.previousKeyId)
    assertValidProofHeaders(result.rebound, {
      method: 'POST',
      path: '/_matrix/client/v3/login',
      tokenHash: 'anonymous',
      expectPublicKey: true,
      expectKeyBacking: 'hardware',
      identity: toExpectedIdentity(result.nextIdentity)
    })
  })

  test('媒体认证拉取携带 Proof 头且 URL 不包含 access_token', async ({ page }) => {
    await openProofRuntimePage(page)
    const accessToken = 'access-token-media'
    const mediaPath = '/_matrix/client/v1/media/download/localhost/media-1'
    const result = await page.evaluate(
      async ({ accessToken, mediaPath }) => {
        const { getRuntimeAwareFetch } = (await import('/src/services/matrix/network/runtimeFetch.ts')) as {
          getRuntimeAwareFetch: () => typeof globalThis.fetch
        }
        const state = (
          window as unknown as {
            __e2eProof: { responses: unknown[]; captured: CapturedRequest[] }
          }
        ).__e2eProof
        state.responses.push({
          status: 200,
          body: { ok: true },
          headers: [['content-type', 'image/png']]
        })
        const response = await getRuntimeAwareFetch()(`http://localhost:8008${mediaPath}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}` }
        })
        return { status: response.status, captured: state.captured }
      },
      { accessToken, mediaPath }
    )
    expect(result.status).toBe(200)
    expect(result.captured).toHaveLength(1)
    expect(result.captured[0]?.url).not.toContain('access_token')
    const headers = lowerHeaders(
      Object.fromEntries((result.captured[0]?.headers ?? []).map(([name, value]) => [name, value]))
    )
    assertValidProofHeaders(headers, {
      method: 'GET',
      path: mediaPath,
      tokenHash: sha256Hex(accessToken),
      expectPublicKey: false
    })
  })

  test('不可重放流式请求在 Proof 校验失败时立即阻断而不重放', async ({ page }) => {
    await openProofRuntimePage(page)
    const outcome = await page.evaluate(async () => {
      const { getRuntimeAwareFetch } = (await import('/src/services/matrix/network/runtimeFetch.ts')) as {
        getRuntimeAwareFetch: () => typeof globalThis.fetch
      }
      const state = (
        window as unknown as {
          __e2eProof: { responses: unknown[]; captured: unknown[] }
        }
      ).__e2eProof
      state.responses.push({ status: 401, body: { errcode: 'M_CLIENT_PROOF_REQUIRED', error: 'replay needed' } })
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]))
          controller.close()
        }
      })
      const request = new Request('http://localhost:8008/_matrix/client/v3/send/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: 'Bearer access-token-stream' },
        body: stream,
        duplex: 'half'
      } as RequestInit & { duplex: 'half' })
      try {
        const response = await getRuntimeAwareFetch()(request)
        return { threw: false, status: response.status, captured: state.captured.length, code: null as string | null }
      } catch (error) {
        const typed = error as { code?: string }
        return { threw: true, status: null, captured: state.captured.length, code: typed.code ?? null }
      }
    })
    expect(outcome).toMatchObject({ threw: true, captured: 1, code: 'M_CLIENT_PROOF_REQUIRED' })
  })

  test('时钟偏移场景：按 X-Tjg-Server-Time 校准后重试使用校准时间戳', async ({ page }) => {
    await openProofRuntimePage(page)
    const serverNow = Date.now() + 2 * 60 * 60 * 1000
    const result = await page.evaluate(async (serverNow) => {
      const { getRuntimeAwareFetch } = (await import('/src/services/matrix/network/runtimeFetch.ts')) as {
        getRuntimeAwareFetch: () => typeof globalThis.fetch
      }
      const state = (
        window as unknown as {
          __e2eProof: { responses: unknown[]; captured: CapturedRequest[] }
        }
      ).__e2eProof
      state.responses.push(
        {
          status: 401,
          body: { errcode: 'M_CLIENT_PROOF_REQUIRED', error: 'expired' },
          headers: [
            ['content-type', 'application/json'],
            ['x-tjg-server-time', String(serverNow)]
          ]
        },
        { status: 200, body: { ok: true } }
      )
      const response = await getRuntimeAwareFetch()('http://localhost:8008/_matrix/client/v3/sync', {
        method: 'GET',
        headers: { Authorization: 'Bearer access-token-clock' }
      })
      return { status: response.status, captured: state.captured }
    }, serverNow)
    expect(result.status).toBe(200)
    expect(result.captured).toHaveLength(2)
    const firstHeaders = lowerHeaders(
      Object.fromEntries((result.captured[0]?.headers ?? []).map(([name, value]) => [name, value]))
    )
    const secondHeaders = lowerHeaders(
      Object.fromEntries((result.captured[1]?.headers ?? []).map(([name, value]) => [name, value]))
    )
    assertValidProofHeaders(firstHeaders, {
      method: 'GET',
      path: '/_matrix/client/v3/sync',
      tokenHash: sha256Hex('access-token-clock'),
      expectPublicKey: false
    })
    assertValidProofHeaders(secondHeaders, {
      method: 'GET',
      path: '/_matrix/client/v3/sync',
      tokenHash: sha256Hex('access-token-clock'),
      expectPublicKey: false
    })
    expect(Math.abs(Number(secondHeaders['x-tjg-timestamp']) - serverNow)).toBeLessThan(5000)
  })

  test('应用证明服务不可用（503）时按退避重试且不广播升级提示', async ({ page }) => {
    await openProofRuntimePage(page)
    const result = await page.evaluate(async () => {
      const { getRuntimeAwareFetch } = (await import('/src/services/matrix/network/runtimeFetch.ts')) as {
        getRuntimeAwareFetch: () => typeof globalThis.fetch
      }
      const { useMitt } = (await import('/src/composables/common/useMitt.ts')) as {
        useMitt: {
          on: (event: string, handler: (payload: unknown) => void, options?: { global?: boolean }) => () => void
        }
      }
      const rejectedEvents: unknown[] = []
      const off = useMitt.on('clientProofRejected', (payload) => rejectedEvents.push(payload), { global: true })
      const state = (
        window as unknown as {
          __e2eProof: { responses: unknown[]; captured: CapturedRequest[] }
        }
      ).__e2eProof
      state.responses.push(
        { status: 503, body: { errcode: 'M_CLIENT_ATTESTATION_UNAVAILABLE', error: 'unavailable' } },
        { status: 503, body: { errcode: 'M_CLIENT_ATTESTATION_UNAVAILABLE', error: 'unavailable' } },
        { status: 200, body: { next_batch: 's3' } }
      )
      const response = await getRuntimeAwareFetch()('http://localhost:8008/_matrix/client/v3/sync', {
        method: 'GET',
        headers: { Authorization: 'Bearer access-token-503' }
      })
      off()
      return { status: response.status, captured: state.captured, rejectedEvents }
    })
    expect(result.status).toBe(200)
    expect(result.captured).toHaveLength(3)
    const nonces = result.captured.map((item) => {
      const normalized = lowerHeaders(Object.fromEntries(item.headers))
      return normalized['x-tjg-nonce']
    })
    expect(new Set(nonces).size).toBe(3)
    expect(result.rejectedEvents).toEqual([])
  })

  test('外部 HTTP 缩略图与表情经带 scope 校验的 runtimeFetch 拉取并渲染为 blob URL', async ({ page }) => {
    for (const capabilityName of ['network', 'mobile']) {
      const allowlist = readHttpScopeAllowlist(capabilityName)
      expect(allowlist, `${capabilityName} capability 必须放行任意外部 HTTP 媒体域名`).toContain('http://*')
      expect(allowlist, `${capabilityName} capability 必须放行任意外部 HTTPS 媒体域名`).toContain('https://*')
    }
    await openProofRuntimePage(page)
    const thumbSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="#f00"/></svg>'
    const emojiSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="8" fill="#0f0"/></svg>'
    const thumbUrl = 'http://cdn.external.example/thumb.svg'
    const emojiUrl = 'http://cdn.external.example/emoji.svg'
    const result = await page.evaluate(
      async ({ thumbSvg, emojiSvg, thumbUrl, emojiUrl }) => {
        const media = (await import('/src/services/matrix/media/authMediaCache.ts')) as {
          ensureAuthenticatedMediaObjectUrl: (
            client: null,
            sourceUrl: string,
            width?: number,
            height?: number
          ) => Promise<string | null>
          resolveAuthenticatedDisplayUrl: (
            client: null,
            sourceUrl: string,
            width?: number,
            height?: number
          ) => string | null
        }
        const state = (
          window as unknown as {
            __e2eProof: { responses: unknown[]; captured: CapturedRequest[] }
          }
        ).__e2eProof
        state.responses.push(
          { status: 200, body: null, bodyText: thumbSvg, headers: [['content-type', 'image/svg+xml']] },
          { status: 200, body: null, bodyText: emojiSvg, headers: [['content-type', 'image/svg+xml']] }
        )
        const thumbBlob = await media.ensureAuthenticatedMediaObjectUrl(null, thumbUrl, 64, 64)
        const emojiBlob = await media.ensureAuthenticatedMediaObjectUrl(null, emojiUrl)
        const cachedThumb = media.resolveAuthenticatedDisplayUrl(null, thumbUrl, 64, 64)
        const loadImage = (src: string): Promise<{ loaded: boolean; width: number; height: number }> =>
          new Promise((resolve) => {
            const img = document.createElement('img')
            img.onload = () => resolve({ loaded: true, width: img.naturalWidth, height: img.naturalHeight })
            img.onerror = () => resolve({ loaded: false, width: 0, height: 0 })
            img.src = src
            document.body.appendChild(img)
          })
        const thumbImage = thumbBlob ? await loadImage(thumbBlob) : { loaded: false, width: 0, height: 0 }
        const emojiImage = emojiBlob ? await loadImage(emojiBlob) : { loaded: false, width: 0, height: 0 }
        return { thumbBlob, emojiBlob, cachedThumb, thumbImage, emojiImage, captured: state.captured }
      },
      { thumbSvg, emojiSvg, thumbUrl, emojiUrl }
    )
    expect(result.thumbBlob).toMatch(/^blob:/)
    expect(result.emojiBlob).toMatch(/^blob:/)
    expect(result.cachedThumb).toBe(result.thumbBlob)
    expect(result.thumbImage).toEqual({ loaded: true, width: 12, height: 12 })
    expect(result.emojiImage).toEqual({ loaded: true, width: 16, height: 16 })
    expect(result.captured).toHaveLength(2)
    expect(result.captured.map((item) => item.url)).toEqual([thumbUrl, emojiUrl])
    for (const request of result.captured) {
      const headers = lowerHeaders(Object.fromEntries(request.headers))
      expect(headers.authorization).toBeUndefined()
      expect(headers['x-tjg-proof']).toBeUndefined()
      expect(headers['x-tjg-install-id']).toBeUndefined()
      expect(headers['x-tjg-token-hash']).toBeUndefined()
      expect(headers['x-tjg-public-key']).toBeUndefined()
      expect(headers['x-tjg-key-backing']).toBeUndefined()
      expect(headers['x-tjg-attestation']).toBeUndefined()
    }
  })
})
