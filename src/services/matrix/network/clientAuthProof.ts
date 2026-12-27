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
import { useMitt } from '@/composables/common/useMitt'
import { MittEnum } from '@/enums'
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
import { isProductionBuild } from '@/utils/productionBuild'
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

export interface ClientDeviceIdentityView {
  installId: string
  keyId: string
  publicKey: string
  algorithm: string
  proofVersion: string
  /** 私钥保管方式：移动端硬件 Keystore/Secure Enclave 为 hardware，软件回退为 software。 */
  backing?: 'hardware' | 'software'
  /** 移动端应使用硬件密钥但回退到软件密钥时为 true。 */
  degraded?: boolean
}

/**
 * 匿名路由集合单一来源：`clientProofRoutes.json` 与
 * `synapse-rust/docs/contracts/fixtures/tjg-client-proof-v1-routes.json` 逐字节一致，
 * 后端 `proof_route_kind` 由同份 fixture 的契约测试守护（契约 §2.4 / §5）。
 *
 * 匿名路径（含登录前探测）允许携带 `X-Tjg-Public-Key`；服务端仅在登录/注册成功后持久化安装记录，
 * 匿名探测不会提前绑定账号。
 */
const ANONYMOUS_PATHS: ReadonlySet<string> = new Set(clientProofRoutes.anonymous_paths)

const CLOCK_SKEW_SYNC_THRESHOLD_MS = 5000
const CLOCK_CALIBRATION_TTL_MS = 30 * 60 * 1000
const IDENTITY_HEALTH_STORAGE_KEY = 'tjg.client-proof.device-identity-health:v1'

/** 契约 §7 可选请求头：登录/刷新上报设备密钥 backing（hardware/software/unknown）。 */
export const CLIENT_PROOF_KEY_BACKING_HEADER = 'X-Tjg-Key-Backing'

export type ClientKeyBacking = 'hardware' | 'software' | 'unknown'

export interface ClientDeviceIdentityHealth {
  backing: ClientKeyBacking
  degraded: boolean
  updatedAt: number
}

let warnedSigningFailure = false
let clientClockOffsetMs = 0
let clockCalibrationInFlight: Promise<boolean> | null = null
let clockCalibratedAt = 0
let warnedClockCalibrationUnavailable = false
let cachedDeviceIdentityHealth: ClientDeviceIdentityHealth | null = null
let deviceIdentityHealthLoaded = false
let identityHealthReportInFlight: Promise<ClientDeviceIdentityView | null> | null = null
let degradedNoticeEmitted = false

function parseServerClockMs(raw: string | number | null | undefined): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d{10,}$/.test(trimmed)) {
    const numeric = Number(trimmed)
    if (!Number.isFinite(numeric)) return null
    return trimmed.length <= 10 ? numeric * 1000 : numeric
  }
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

function applyServerClockMs(serverMs: number | null): boolean {
  if (serverMs === null) return false
  const offset = serverMs - Date.now()
  if (Math.abs(offset) < CLOCK_SKEW_SYNC_THRESHOLD_MS) {
    clientClockOffsetMs = 0
    return false
  }
  if (Math.abs(offset - clientClockOffsetMs) < 1000) return false
  clientClockOffsetMs = offset
  return true
}

/**
 * 根据响应头校准客户端 Proof 时间戳偏移。
 *
 * 优先读取标准 `Date` 头（原生通道可直接读取）；浏览器跨域 fallback 未暴露 `Date` 时，
 * 兼容服务端显式暴露的 `X-Tjg-Server-Time` / `X-Server-Time` 头。返回是否发生了有效校准。
 */
export function calibrateClientClockFromResponse(response: Pick<Response, 'headers'> | null | undefined): boolean {
  const headers = response?.headers
  const candidates = [headers?.get?.('date'), headers?.get?.('x-tjg-server-time'), headers?.get?.('x-server-time')]
  for (const candidate of candidates) {
    const serverMs = parseServerClockMs(candidate)
    if (serverMs !== null) return applyServerClockMs(serverMs)
  }
  return false
}

/**
 * 从响应体（`/_matrix/client/versions` 的 `server_time_ms` / `server_time`）校准时钟。
 *
 * 用于浏览器 fallback 无法读取跨域 `Date` 头的场景（契约 §2.5 免鉴权校时信号）。
 */
export function calibrateClientClockFromResponseBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  const record = body as Record<string, unknown>
  for (const key of ['server_time_ms', 'server_time']) {
    const value = record[key]
    if (typeof value === 'number' || typeof value === 'string') {
      const serverMs = parseServerClockMs(value)
      if (serverMs !== null) return applyServerClockMs(serverMs)
    }
  }
  return false
}

/** 直接按服务端时间戳（毫秒）校准，供校时接口/测试使用。 */
export function calibrateClientClockFromServerTime(serverMs: number): boolean {
  return applyServerClockMs(parseServerClockMs(serverMs))
}

function resolveHomeserverBaseUrl(homeserverUrl?: string): string | null {
  const raw = (homeserverUrl ?? (import.meta.env.VITE_HOMESERVER_URL as string | undefined) ?? '').trim()
  return raw.length > 0 ? raw.replace(/\/+$/, '') : null
}

async function resolveClockFetch(fetchImpl?: typeof fetch): Promise<typeof fetch> {
  if (fetchImpl) return fetchImpl
  if (hasTauriRuntime()) {
    try {
      const nativeModule = await import('@tauri-apps/plugin-http')
      return nativeModule.fetch as typeof fetch
    } catch {
      // 原生模块不可用时回退全局 fetch
    }
  }
  return globalThis.fetch.bind(globalThis)
}

/**
 * 通过免鉴权的 `/_matrix/client/versions` 主动校准客户端与服务端时钟偏移。
 *
 * 浏览器 fallback 若无法读取 `Date` 头，再用响应体 `server_time_ms` 兜底；
 * 两者均不可用时记录一次告警，不再静默失败。
 */
export async function calibrateClientClockFromServer(
  homeserverUrl?: string,
  fetchImpl?: typeof fetch
): Promise<boolean> {
  if (!isClientProofEnabled()) return false
  const baseUrl = resolveHomeserverBaseUrl(homeserverUrl)
  if (!baseUrl) return false
  try {
    const clockFetch = await resolveClockFetch(fetchImpl)
    const response = await clockFetch(`${baseUrl}${CLIENT_VERSIONS}`, {
      method: 'GET',
      credentials: 'omit'
    })
    let calibrated = calibrateClientClockFromResponse(response)
    if (!calibrated) {
      try {
        calibrated = calibrateClientClockFromResponseBody(await response.clone().json())
      } catch {
        // 响应体非 JSON 或不可读：继续按未校准处理
      }
    }
    if (!calibrated && response.ok && !warnedClockCalibrationUnavailable) {
      warnedClockCalibrationUnavailable = true
      logger.warn('服务端未提供可读时钟信号（Date 头或 server_time_ms），无法校准客户端时钟偏移')
    }
    return calibrated
  } catch (error) {
    logger.debug(`主动校准客户端时钟失败: ${String(error)}`)
    return false
  }
}

/**
 * 登录前/启动时主动校时（带 TTL 缓存与并发去重）。
 *
 * 避免设备时钟偏差导致首个 Proof 请求必然失败一次；失败不抛错，调用方可继续登录流程。
 */
export async function ensureClientClockCalibrated(homeserverUrl?: string, fetchImpl?: typeof fetch): Promise<boolean> {
  if (!isClientProofEnabled()) return false
  if (clockCalibrationInFlight) return clockCalibrationInFlight
  if (clockCalibratedAt > 0 && Math.abs(Date.now() - clockCalibratedAt) < CLOCK_CALIBRATION_TTL_MS) {
    return false
  }
  clockCalibrationInFlight = calibrateClientClockFromServer(homeserverUrl, fetchImpl).finally(() => {
    clockCalibrationInFlight = null
    clockCalibratedAt = Date.now()
  })
  return clockCalibrationInFlight
}

/** 当前客户端与服务端时钟偏移（毫秒），用于 proof 签名时间戳校准。 */
export function getClientClockOffsetMs(): number {
  return clientClockOffsetMs
}

export function __resetClientClockOffsetForTests(): void {
  clientClockOffsetMs = 0
  clockCalibrationInFlight = null
  clockCalibratedAt = 0
  warnedClockCalibrationUnavailable = false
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
    if (clientClockOffsetMs === 0) {
      return await invoke<ClientProofHeadersResponse>('sign_client_proof', args)
    }
    return await invoke<ClientProofHeadersResponse>('sign_client_proof', {
      ...args,
      timestampMs: Date.now() + clientClockOffsetMs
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

/** 读取当前安装实例的公开设备身份（不含私钥材料）。 */
export async function getClientDeviceIdentity(): Promise<ClientDeviceIdentityView> {
  try {
    return await invoke<ClientDeviceIdentityView>('get_client_device_identity')
  } catch (error) {
    throw new ClientProofError('client device identity unavailable', 'identity_unavailable', { cause: error })
  }
}

function normalizeKeyBacking(backing: ClientDeviceIdentityView['backing']): ClientKeyBacking {
  return backing === 'hardware' || backing === 'software' ? backing : 'unknown'
}

function readPersistedIdentityHealth(): ClientDeviceIdentityHealth | null {
  try {
    const storage = globalThis.localStorage
    if (!storage) return null
    const raw = storage.getItem(IDENTITY_HEALTH_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ClientDeviceIdentityHealth>
    if (parsed.backing !== 'hardware' && parsed.backing !== 'software' && parsed.backing !== 'unknown') {
      return null
    }
    return {
      backing: parsed.backing,
      degraded: Boolean(parsed.degraded),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
    }
  } catch {
    return null
  }
}

function persistIdentityHealth(health: ClientDeviceIdentityHealth): void {
  cachedDeviceIdentityHealth = health
  deviceIdentityHealthLoaded = true
  try {
    globalThis.localStorage?.setItem(IDENTITY_HEALTH_STORAGE_KEY, JSON.stringify(health))
  } catch {
    // 存储不可用（隐私模式/配额）时仍保留内存态
  }
}

/** 读取最近一次持久化的设备密钥 backing/降级状态（供诊断与登录前提示）。 */
export function getClientDeviceIdentityHealth(): ClientDeviceIdentityHealth | null {
  if (!deviceIdentityHealthLoaded) {
    deviceIdentityHealthLoaded = true
    cachedDeviceIdentityHealth = readPersistedIdentityHealth()
  }
  return cachedDeviceIdentityHealth
}

function recordClientDeviceIdentityHealth(identity: ClientDeviceIdentityView): ClientDeviceIdentityHealth {
  const backing = normalizeKeyBacking(identity.backing)
  const degraded = Boolean(identity.degraded) || backing === 'software'
  const health: ClientDeviceIdentityHealth = { backing, degraded, updatedAt: Date.now() }
  persistIdentityHealth(health)
  if (!degraded) {
    degradedNoticeEmitted = false
    return health
  }
  logger.warn(`客户端设备密钥处于软件回退模式（backing=${backing}, degraded=${String(degraded)}），未受硬件密钥保护`)
  if (!degradedNoticeEmitted) {
    degradedNoticeEmitted = true
    useMitt.emit(MittEnum.CLIENT_KEY_DEGRADED, { backing, degraded })
  }
  return health
}

/**
 * 检查、持久化并上报设备密钥 backing 状态：软件回退（无硬件密钥保护）时持久化
 * `backing/degraded`、记录告警并广播用户可见提示；后续登录/refresh 请求会携带
 * `X-Tjg-Key-Backing` 供服务端指标/审计日志留痕（F-07 / 契约 §7）。
 */
export async function reportClientDeviceIdentityHealth(options?: {
  force?: boolean
}): Promise<ClientDeviceIdentityView | null> {
  if (!isClientProofEnabled() || !hasTauriRuntime()) return null
  if (identityHealthReportInFlight && !options?.force) return identityHealthReportInFlight
  const report = (async () => {
    try {
      const identity = await getClientDeviceIdentity()
      recordClientDeviceIdentityHealth(identity)
      return identity
    } catch (error) {
      logger.debug(`读取客户端设备身份健康状态失败: ${String(error)}`)
      return null
    }
  })()
  identityHealthReportInFlight = report
  return report
}

/**
 * 重置本机客户端设备身份：清除安全存储中的旧私钥并生成新的 install_id/key_id/keypair。
 * 仅在服务端返回 M_CLIENT_REVOKED 时调用，用于解除被吊销设备身份的登录死锁。
 */
export async function resetClientDeviceIdentity(): Promise<ClientDeviceIdentityView> {
  try {
    const identity = await invoke<ClientDeviceIdentityView>('reset_client_device_identity')
    identityHealthReportInFlight = null
    recordClientDeviceIdentityHealth(identity)
    return identity
  } catch (error) {
    throw new ClientProofError('client device identity reset failed', 'identity_unavailable', { cause: error })
  }
}

/** 测试用：重置日志节流与设备身份健康状态。 */
export function __resetClientProofWarningsForTests(): void {
  warnedSigningFailure = false
  cachedDeviceIdentityHealth = null
  deviceIdentityHealthLoaded = false
  identityHealthReportInFlight = null
  degradedNoticeEmitted = false
}
