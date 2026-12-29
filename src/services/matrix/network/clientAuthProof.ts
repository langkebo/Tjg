/**
 * TJG-Client-Proof v1 客户端注入适配。
 *
 * 协议与路由分类见 `synapse-rust/docs/CLIENT_ACCESS_SECURITY_OPTIMIZATION_2026-12-27.md`：
 * - 私钥由 Rust 侧 `device_identity` 安全存储保管，JS 只调用 `sign_client_proof` 拿签名头；
 * - `VITE_CLIENT_PROOF_MODE=off`（默认）时不调用任何命令、不修改请求；
 * - `audit` 仅附加头并记录失败，不阻断请求；
 * - `enforce` 下签名失败直接抛错，且生产构建禁止浏览器回退与非 Tauri 启动。
 */
import { invoke } from '@tauri-apps/api/core'
import {
  CLIENT_VERSIONS,
  MATRIX_ROOT,
  PREFIX_FEDERATION,
  PREFIX_KEY,
  PREFIX_SYNAPSE_WORKER,
  PREFIX_V3,
  SYNAPSE_ROOT
} from '@/services/matrix/paths/prefixes'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { APP_VERSION } from '@/utils/appVersion'
import { createLogger } from '@/utils/Logger'
import { getClientClockOffsetMs } from './clientProofClock'
import {
  __resetClientProofIdentityHealthForTests,
  CLIENT_PROOF_KEY_BACKING_HEADER,
  getClientDeviceIdentityHealth
} from './clientProofIdentityHealth'
import { getClientProofMode } from './clientProofMode'
import clientProofRoutes from './clientProofRoutes.json'
import {
  buildClientProofHeaderEntries,
  CLIENT_PROOF_ATTESTATION_HEADER,
  CLIENT_PROOF_HEADER_NAMES,
  type ClientProofHeadersResponse,
  recordClientProofBlocked,
  recordClientProofFailed,
  recordClientProofInjected
} from './clientProofSigning'
import { type ClientKeyBacking, ClientProofError } from './clientProofTypes'

export {
  __resetClientClockOffsetForTests,
  calibrateClientClockFromResponse,
  calibrateClientClockFromResponseBody,
  calibrateClientClockFromServer,
  calibrateClientClockFromServerTime,
  ensureClientClockCalibrated,
  getClientClockOffsetMs
} from './clientProofClock'
export {
  CLIENT_PROOF_KEY_BACKING_HEADER,
  getClientDeviceIdentity,
  getClientDeviceIdentityHealth,
  reportClientDeviceIdentityHealth,
  resetClientDeviceIdentity
} from './clientProofIdentityHealth'
export {
  type ClientProofMode,
  getClientProofMode,
  isClientProofBrowserFallbackForbidden,
  isClientProofEnabled,
  isClientProofEnforced,
  isClientProofRuntimeBlocked,
  isClientProofStartupVerificationRequired,
  resolveClientProofMode
} from './clientProofMode'
export {
  buildClientProofHeaderEntries,
  buildClientProofSigningInput,
  CLIENT_PROOF_ATTESTATION_HEADER,
  CLIENT_PROOF_HEADER_NAMES,
  CLIENT_PROOF_VERSION,
  type ClientProofAuditCounters,
  type ClientProofHeadersResponse,
  type ClientProofSigningInputParts,
  getClientProofAuditCounters,
  recordClientProofBlocked,
  recordClientProofFailed,
  recordClientProofInjected,
  recordClientProofReplayRetried,
  resetClientProofAuditCounters
} from './clientProofSigning'
export {
  type ClientDeviceIdentityHealth,
  type ClientDeviceIdentityView,
  type ClientKeyBacking,
  ClientProofError,
  type ClientProofFailureReason
} from './clientProofTypes'

const logger = createLogger('ClientProof')

type ClientProofRouteKind = 'anonymous' | 'refresh' | 'access'
/**
 * 匿名路由集合单一来源：`clientProofRoutes.json` 与
 * `synapse-rust/docs/contracts/fixtures/tjg-client-proof-v1-routes.json` 逐字节一致，
 * 后端 `proof_route_kind` 由同份 fixture 的契约测试守护（契约 §2.4 / §5）。
 *
 * 匿名路径（含登录前探测）允许携带 `X-Tjg-Public-Key`；服务端仅在登录/注册成功后持久化安装记录，
 * 匿名探测不会提前绑定账号。
 */
const ANONYMOUS_PATHS: ReadonlySet<string> = new Set(clientProofRoutes.anonymous_paths)

let warnedSigningFailure = false

function resolveMethod(input: URL | RequestInfo | undefined, init: RequestInit | undefined): string {
  if (typeof init?.method === 'string' && init.method.length > 0) {
    return init.method.toUpperCase()
  }
  if (typeof Request !== 'undefined' && input instanceof Request && input.method.length > 0) {
    return input.method.toUpperCase()
  }
  return 'GET'
}

interface ResolvedRequestPath {
  pathname: string
  pathWithQuery: string
}

function resolveRequestPath(url: string): ResolvedRequestPath | null {
  try {
    const parsed = new URL(url, 'http://client.invalid')
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.pathname.startsWith('/')) return null
    return { pathname: parsed.pathname, pathWithQuery: `${parsed.pathname}${parsed.search}` }
  } catch {
    return null
  }
}

/** 仅对 Matrix / Synapse API 路径签名；健康检查、版本、联邦与内部通道直接放行。 */
function isProofApplicablePath(pathname: string): boolean {
  if (!pathname.startsWith(`${MATRIX_ROOT}/`) && !pathname.startsWith(SYNAPSE_ROOT)) return false
  if (pathname.startsWith(PREFIX_FEDERATION) || pathname.startsWith(PREFIX_KEY)) return false
  if (pathname.startsWith(PREFIX_SYNAPSE_WORKER)) return false
  if (pathname === CLIENT_VERSIONS || pathname === `${PREFIX_V3}/versions`) return false
  return true
}

function classifyProofRoute(method: string, pathname: string): ClientProofRouteKind {
  if (method === 'POST' && pathname.endsWith('/refresh')) return 'refresh'
  if (ANONYMOUS_PATHS.has(pathname)) return 'anonymous'
  return 'access'
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {}
  if (!headers) return record
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value, key) => {
      record[key] = value
    })
    return record
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      record[key] = value
    }
    return record
  }
  return { ...(headers as Record<string, string>) }
}

function readHeaderValue(init: RequestInit | undefined, name: string): string | null {
  const headers = init?.headers
  if (!headers) return null
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name)
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === name.toLowerCase())
    return found ? found[1] : null
  }
  const record = headers as Record<string, string>
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
  return key === undefined ? null : record[key]
}

function extractBearerToken(input: URL | RequestInfo | undefined, init: RequestInit | undefined): string | null {
  let authorization = readHeaderValue(init, 'authorization')
  if (!authorization && typeof Request !== 'undefined' && input instanceof Request) {
    authorization = input.headers.get('authorization')
  }
  if (!authorization) return null
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  return match?.[1]?.trim() || null
}

async function readBodyText(
  input: URL | RequestInfo | undefined,
  init: RequestInit | undefined
): Promise<string | null> {
  const body = init?.body
  if (typeof body === 'string') return body
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString()
  if (body instanceof ArrayBuffer) {
    return new TextDecoder().decode(body)
  }
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(body)
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    try {
      return await body.text()
    } catch {
      return null
    }
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    try {
      return await input.clone().text()
    } catch {
      return null
    }
  }
  return null
}

async function extractRefreshToken(
  input: URL | RequestInfo | undefined,
  init: RequestInit | undefined
): Promise<string | null> {
  const raw = await readBodyText(input, init)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { refresh_token?: unknown }
    if (typeof parsed.refresh_token === 'string' && parsed.refresh_token.length > 0) {
      return parsed.refresh_token
    }
  } catch {
    // 非 JSON 请求体：继续尝试表单编码
  }
  try {
    const params = new URLSearchParams(raw)
    const token = params.get('refresh_token')
    return token && token.length > 0 ? token : null
  } catch {
    return null
  }
}

function resolvePlatformLabel(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  if (/android/i.test(ua)) return 'android'
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios'
  if (/macintosh|mac os x/i.test(ua)) return 'macos'
  if (/windows/i.test(ua)) return 'windows'
  if (/linux/i.test(ua)) return 'linux'
  return 'desktop'
}

/**
 * 大小写不敏感地取出并移除指定请求头，返回首个匹配值。
 *
 * `Headers` 转成普通对象后键名会被规范化为小写；若保留旧键再写入契约规范名，
 * 同一次请求可能出现重复/陈旧头（例如跨请求复用的 Headers 上残留的
 * `x-tjg-attestation`、`x-tjg-public-key`），导致服务端验签失败。
 */
function takeHeaderValue(headers: Record<string, string>, name: string): string | null {
  const lower = name.toLowerCase()
  let value: string | null = null
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue
    if (value === null) value = headers[key]
    delete headers[key]
  }
  return value
}

function mergeClientProofHeaders(
  init: RequestInit | undefined,
  proofHeaders: ClientProofHeadersResponse,
  keyBacking?: ClientKeyBacking | null
): RequestInit {
  const headers = headersToRecord(init?.headers)
  for (const name of [...CLIENT_PROOF_HEADER_NAMES, CLIENT_PROOF_ATTESTATION_HEADER, CLIENT_PROOF_KEY_BACKING_HEADER]) {
    takeHeaderValue(headers, name)
  }
  const platform = takeHeaderValue(headers, 'X-Tjg-Platform') ?? resolvePlatformLabel()
  const appVersion = takeHeaderValue(headers, 'X-Tjg-App-Version') ?? APP_VERSION
  for (const [name, value] of buildClientProofHeaderEntries(proofHeaders)) {
    headers[name] = value
  }
  headers['X-Tjg-Platform'] = platform
  headers['X-Tjg-App-Version'] = appVersion
  if (keyBacking && keyBacking !== 'unknown') {
    headers[CLIENT_PROOF_KEY_BACKING_HEADER] = keyBacking
  }
  return { ...init, headers }
}

/** 仅匿名登录/注册/探测与 refresh 携带可选 `X-Tjg-Key-Backing`（契约 §1 / §7）。 */
function resolveKeyBackingHeader(routeKind: ClientProofRouteKind): ClientKeyBacking | null {
  if (routeKind !== 'anonymous' && routeKind !== 'refresh') return null
  const health = getClientDeviceIdentityHealth()
  if (!health || health.backing === 'unknown') return null
  return health.backing
}

async function invokeSignClientProof(args: {
  method: string
  path: string
  token: string | null
  includePublicKey: boolean
}): Promise<ClientProofHeadersResponse> {
  try {
    const clockOffsetMs = getClientClockOffsetMs()
    if (clockOffsetMs === 0) {
      return await invoke<ClientProofHeadersResponse>('sign_client_proof', args)
    }
    return await invoke<ClientProofHeadersResponse>('sign_client_proof', {
      ...args,
      timestampMs: Date.now() + clockOffsetMs
    })
  } catch (error) {
    throw new ClientProofError('client proof signing failed', 'sign_failed', { cause: error })
  }
}

/**
 * 为单次请求生成并注入 TJG-Client-Proof v1 头（每次发送/重试都应重新调用以刷新时间戳与 nonce）。
 *
 * - `off`：原样返回 `init`（同一引用，零副作用）；
 * - `audit`：附加 Proof，失败只记录日志并继续发送；
 * - `enforce`：附加 Proof，失败抛出 {@link ClientProofError} 阻止未签名请求。
 */
export async function applyClientProofHeaders(
  url: string,
  init: RequestInit | undefined,
  input?: URL | RequestInfo
): Promise<RequestInit | undefined> {
  const mode = getClientProofMode()
  if (mode === 'off') return init
  const resolvedPath = resolveRequestPath(url)
  if (!resolvedPath || !isProofApplicablePath(resolvedPath.pathname)) return init
  if (!hasTauriRuntime()) {
    if (mode === 'enforce') {
      recordClientProofBlocked()
      throw new ClientProofError('client proof requires the Tauri runtime', 'runtime_unavailable')
    }
    return init
  }
  const method = resolveMethod(input, init)
  const routeKind = classifyProofRoute(method, resolvedPath.pathname)
  let token: string | null = null
  if (routeKind === 'access') {
    token = extractBearerToken(input, init)
  } else if (routeKind === 'refresh') {
    token = await extractRefreshToken(input, init)
    if (!token) {
      if (mode === 'enforce') {
        recordClientProofBlocked()
        throw new ClientProofError('refresh request is missing refresh_token', 'refresh_token_missing')
      }
      return init
    }
  }
  const includePublicKey = routeKind === 'anonymous'
  try {
    const proofHeaders = await invokeSignClientProof({
      method,
      path: resolvedPath.pathWithQuery,
      token,
      includePublicKey
    })
    const merged = mergeClientProofHeaders(init, proofHeaders, resolveKeyBackingHeader(routeKind))
    recordClientProofInjected()
    return merged
  } catch (error) {
    recordClientProofFailed()
    if (mode === 'enforce') {
      recordClientProofBlocked()
      throw error instanceof ClientProofError
        ? error
        : new ClientProofError('client proof signing failed', 'sign_failed', { cause: error })
    }
    if (!warnedSigningFailure) {
      warnedSigningFailure = true
      const reason = error instanceof ClientProofError ? error.reason : 'sign_failed'
      logger.warn(`客户端 Proof 生成失败（audit 模式继续发送）: reason=${reason}`)
    }
    return init
  }
}

/** 测试用：重置日志节流与设备身份健康状态。 */
export function __resetClientProofWarningsForTests(): void {
  warnedSigningFailure = false
  __resetClientProofIdentityHealthForTests()
}
