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
  PREFIX_ADMIN_V1,
  PREFIX_CLIENT,
  PREFIX_FEDERATION,
  PREFIX_KEY,
  PREFIX_SYNAPSE_WORKER,
  PREFIX_V3,
  SYNAPSE_ROOT
} from '@/services/matrix/paths/prefixes'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { APP_VERSION } from '@/utils/appVersion'
import { createLogger } from '@/utils/Logger'

const PREFIX_R0 = `${PREFIX_CLIENT}/r0`

const logger = createLogger('ClientProof')

export type ClientProofMode = 'off' | 'audit' | 'enforce'
type ClientProofRouteKind = 'anonymous' | 'refresh' | 'access'
export type ClientProofFailureReason =
  | 'client_proof_failed'
  | 'runtime_unavailable'
  | 'refresh_token_missing'
  | 'sign_failed'
  | 'identity_unavailable'

/** 客户端 Proof 处理失败（enforce 模式抛出，供上层展示错误）。 */
export class ClientProofError extends Error {
  readonly reason: ClientProofFailureReason

  constructor(
    message: string,
    reason: ClientProofFailureReason = 'client_proof_failed',
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = 'ClientProofError'
    this.reason = reason
  }
}

export interface ClientProofHeadersResponse {
  proofVersion: string
  installId: string
  keyId: string
  timestamp: string
  nonce: string
  tokenHash: string
  proof: string
  publicKey?: string | null
}

export interface ClientDeviceIdentityView {
  installId: string
  keyId: string
  publicKey: string
  algorithm: string
  proofVersion: string
}

export interface ClientProofSigningInputParts {
  installId: string
  keyId: string
  timestamp: string | number
  nonce: string
  method: string
  path: string
  tokenHash: string
}

/**
 * 客户端 Proof 审计计数（仅内存、只读展示，不含 proof/signature/token 原文）。
 *
 * 口径：
 * - `injected`：成功附加契约 Proof 头的请求次数；
 * - `failed`：Proof 签名 IPC 失败的次数（不含未进入签名阶段的门禁）；
 * - `replayRetried`：响应 `M_CLIENT_PROOF_REQUIRED` / `M_CLIENT_PROOF_REPLAY` 触发的一次重签重试；
 * - `blocked`：enforce 阻断次数（缺 Tauri 运行时、缺 refresh_token、签名失败、重试仍为 Proof
 *   类错误、启动门禁命中）。enforce 下签名失败属于“一次失败 + 一次阻断”，会在 `failed`
 *   与 `blocked` 各计一次；`runtime_unavailable` / `refresh_token_missing` 未发起签名，
 *   只计 `blocked`。
 */
export interface ClientProofAuditCounters {
  injected: number
  failed: number
  replayRetried: number
  blocked: number
}

export const CLIENT_PROOF_VERSION = '1'
const CLIENT_PROOF_SIGNING_PREFIX = 'v1'

/** 契约头名称与固定注入顺序（与共享 fixture 的 headers 顺序一致）。 */
export const CLIENT_PROOF_HEADER_NAMES = [
  'X-Tjg-Proof-Version',
  'X-Tjg-Install-Id',
  'X-Tjg-Key-Id',
  'X-Tjg-Timestamp',
  'X-Tjg-Nonce',
  'X-Tjg-Token-Hash',
  'X-Tjg-Proof',
  'X-Tjg-Public-Key'
] as const

/**
 * 拼接 TJG-Client-Proof v1 的签名载荷（8 行，`\n` 分隔）。
 *
 * 私钥签名只发生在 Rust 侧，此纯函数用于契约测试断言前端理解与
 * `device_identity.rs` / 共享 fixture 完全一致。
 */
export function buildClientProofSigningInput(parts: ClientProofSigningInputParts): string {
  return [
    CLIENT_PROOF_SIGNING_PREFIX,
    parts.installId,
    parts.keyId,
    String(parts.timestamp),
    parts.nonce,
    parts.method.toUpperCase(),
    parts.path,
    parts.tokenHash
  ].join('\n')
}

/** 生成有序的契约 Proof 头条目（`X-Tjg-Public-Key` 仅在首次绑定匿名请求时出现）。 */
export function buildClientProofHeaderEntries(proofHeaders: ClientProofHeadersResponse): Array<[string, string]> {
  const entries: Array<[string, string]> = [
    ['X-Tjg-Proof-Version', proofHeaders.proofVersion],
    ['X-Tjg-Install-Id', proofHeaders.installId],
    ['X-Tjg-Key-Id', proofHeaders.keyId],
    ['X-Tjg-Timestamp', proofHeaders.timestamp],
    ['X-Tjg-Nonce', proofHeaders.nonce],
    ['X-Tjg-Token-Hash', proofHeaders.tokenHash],
    ['X-Tjg-Proof', proofHeaders.proof]
  ]
  if (proofHeaders.publicKey) {
    entries.push(['X-Tjg-Public-Key', proofHeaders.publicKey])
  }
  return entries
}

const auditCounters: ClientProofAuditCounters = {
  injected: 0,
  failed: 0,
  replayRetried: 0,
  blocked: 0
}

/** 读取客户端 Proof 审计计数快照（只读副本，供诊断面板展示）。 */
export function getClientProofAuditCounters(): ClientProofAuditCounters {
  return { ...auditCounters }
}

/** 测试/诊断重置：清空客户端 Proof 审计计数。 */
export function resetClientProofAuditCounters(): void {
  auditCounters.injected = 0
  auditCounters.failed = 0
  auditCounters.replayRetried = 0
  auditCounters.blocked = 0
}

/** 记录一次已注入契约 Proof 头的请求（诊断只读计数）。 */
export function recordClientProofInjected(): void {
  auditCounters.injected += 1
}

/** 记录一次 Proof 签名 IPC 失败（未进入签名阶段的门禁不计入此数）。 */
export function recordClientProofFailed(): void {
  auditCounters.failed += 1
}

/** 记录一次 M_CLIENT_PROOF_REPLAY / REQUIRED 触发的重签重试。 */
export function recordClientProofReplayRetried(): void {
  auditCounters.replayRetried += 1
}

/** 记录一次 enforce/启动门禁阻断（缺运行时、缺 refresh_token、签名失败、Proof 类重试失败）。 */
export function recordClientProofBlocked(): void {
  auditCounters.blocked += 1
}

/** 与后端中间件 `proof_route_kind` 保持一致的匿名路由集合。 */
const ANONYMOUS_PATHS: ReadonlySet<string> = new Set([
  `${PREFIX_V3}/login`,
  `${PREFIX_R0}/login`,
  `${PREFIX_V3}/register`,
  `${PREFIX_R0}/register`,
  `${PREFIX_V3}/register/available`,
  `${PREFIX_R0}/register/available`,
  `${PREFIX_V3}/register/email/requestToken`,
  `${PREFIX_R0}/register/email/requestToken`,
  `${PREFIX_V3}/register/email/submitToken`,
  `${PREFIX_R0}/register/email/submitToken`,
  `${PREFIX_V3}/account/password`,
  `${PREFIX_R0}/account/password`,
  `${PREFIX_V3}/account/password/email/requestToken`,
  `${PREFIX_R0}/account/password/email/requestToken`,
  `${PREFIX_V3}/account/password/email/submitToken`,
  `${PREFIX_R0}/account/password/email/submitToken`,
  `${PREFIX_ADMIN_V1}/register`,
  `${PREFIX_ADMIN_V1}/register/nonce`
])

let warnedSigningFailure = false

function isProductionBuild(): boolean {
  const prod: unknown = import.meta.env.PROD
  return prod === true || prod === 'true'
}

/** 解析 `VITE_CLIENT_PROOF_MODE`，非法值回退 `off`。 */
export function resolveClientProofMode(raw: string | undefined): ClientProofMode {
  const normalized = String(raw ?? '')
    .trim()
    .toLowerCase()
  if (normalized === 'audit' || normalized === 'enforce') return normalized
  return 'off'
}

/** 读取构建期 `VITE_CLIENT_PROOF_MODE` 开关；未配置或非法值一律按 `off` 处理。 */
export function getClientProofMode(): ClientProofMode {
  return resolveClientProofMode(import.meta.env.VITE_CLIENT_PROOF_MODE)
}

/** 关闭模式下不注入任何 Proof 逻辑。 */
export function isClientProofEnabled(): boolean {
  return getClientProofMode() !== 'off'
}

/** 当前是否处于 `enforce`（生产强制 Proof）模式。 */
export function isClientProofEnforced(): boolean {
  return getClientProofMode() === 'enforce'
}

/** 生产构建 + `enforce` 且缺少 Tauri 运行时：应停止应用初始化。 */
export function isClientProofRuntimeBlocked(): boolean {
  return isProductionBuild() && isClientProofEnforced() && !hasTauriRuntime()
}

/** 生产构建 + `enforce` 时禁止运行时回退到浏览器 fetch。 */
export function isClientProofBrowserFallbackForbidden(): boolean {
  return isProductionBuild() && isClientProofEnforced()
}

/** 生产构建 + `enforce` 时启动须校验设备身份密钥可用（失败拒绝启动）。 */
export function isClientProofStartupVerificationRequired(): boolean {
  return isProductionBuild() && isClientProofEnforced()
}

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

function mergeClientProofHeaders(init: RequestInit | undefined, proofHeaders: ClientProofHeadersResponse): RequestInit {
  const headers = headersToRecord(init?.headers)
  for (const [name, value] of buildClientProofHeaderEntries(proofHeaders)) {
    headers[name] = value
  }
  if (!proofHeaders.publicKey) {
    delete headers['X-Tjg-Public-Key']
  }
  headers['X-Tjg-Platform'] = headers['X-Tjg-Platform'] ?? resolvePlatformLabel()
  headers['X-Tjg-App-Version'] = headers['X-Tjg-App-Version'] ?? APP_VERSION
  return { ...init, headers }
}

async function invokeSignClientProof(args: {
  method: string
  path: string
  token: string | null
  includePublicKey: boolean
}): Promise<ClientProofHeadersResponse> {
  try {
    return await invoke<ClientProofHeadersResponse>('sign_client_proof', args)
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
    const merged = mergeClientProofHeaders(init, proofHeaders)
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

/** 读取当前安装实例的公开设备身份（不含私钥材料）。 */
export async function getClientDeviceIdentity(): Promise<ClientDeviceIdentityView> {
  try {
    return await invoke<ClientDeviceIdentityView>('get_client_device_identity')
  } catch (error) {
    throw new ClientProofError('client device identity unavailable', 'identity_unavailable', { cause: error })
  }
}

/** 测试用：重置日志节流状态。 */
export function __resetClientProofWarningsForTests(): void {
  warnedSigningFailure = false
}
