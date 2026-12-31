import { resolveMatrixSessionEndpointConfig } from '@/services/backend/config'
import { CLIENT_VERSIONS } from '@/services/matrix/paths/prefixes'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { createLogger } from '@/utils/Logger'
import { isClientProofEnabled } from './clientProofMode'

const logger = createLogger('ClientProofClock')
const CLOCK_SKEW_SYNC_THRESHOLD_MS = 5000
const CLOCK_CALIBRATION_TTL_MS = 30 * 60 * 1000

let clientClockOffsetMs = 0
let clockCalibrationInFlight: Promise<boolean> | null = null
let clockCalibratedAt = 0
let clockCalibratedBaseUrl = ''
let warnedClockCalibrationUnavailable = false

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
  const raw = (homeserverUrl ?? resolveMatrixSessionEndpointConfig().homeserverUrl).trim()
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
  const baseUrl = resolveHomeserverBaseUrl(homeserverUrl) ?? ''
  if (clockCalibrationInFlight) return clockCalibrationInFlight
  if (
    baseUrl === clockCalibratedBaseUrl &&
    clockCalibratedAt > 0 &&
    Math.abs(Date.now() - clockCalibratedAt) < CLOCK_CALIBRATION_TTL_MS
  ) {
    return false
  }
  clockCalibrationInFlight = calibrateClientClockFromServer(baseUrl || undefined, fetchImpl).finally(() => {
    clockCalibrationInFlight = null
    clockCalibratedAt = Date.now()
    clockCalibratedBaseUrl = baseUrl
  })
  return clockCalibrationInFlight
}

/** 当前客户端与服务端时钟偏移（毫秒），用于 proof 签名时间戳校准。 */
export function getClientClockOffsetMs(): number {
  return clientClockOffsetMs
}

/** 重置时钟校准状态（测试用）。 */
export function __resetClientClockOffsetForTests(): void {
  clientClockOffsetMs = 0
  clockCalibrationInFlight = null
  clockCalibratedAt = 0
  clockCalibratedBaseUrl = ''
  warnedClockCalibrationUnavailable = false
}
