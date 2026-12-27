/**
 * Runtime fetch 观测与诊断：按 host 聚合的原生通道失败/fallback 告警、计数器与快照。
 *
 * 由 `runtimeFetch.ts` re-export 公共指标 API，调用方仍从 `runtimeFetch` 导入。
 */
import { MATRIX_ROOT, PREFIX_VENDOR_V1 } from '@/services/matrix/paths/prefixes'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('RuntimeFetch')

/**
 * 原生通道异常按 host 聚合。
 *
 * 背景（2026-10-13 实测日志）：capability `http:default.allow` 缺 homeserver host 时，
 * `tauri-plugin-http` 会**对每一个请求**抛出同一条
 * `url not allowed on the configured scope`。homeserver 上跑着 /sync 长轮询与
 * presence 心跳 ⇒ 该 WARN 每几十秒刷一条，把 `logToTauriPlugin` 通道淹掉，
 * 真正的关键行反而看不见。scope 类错误是**配置性**的（同一 host 恒真），
 * 按 host 聚合一次即可定位；重复出现只留 debug + 计数。
 *
 * 用 host（含端口）而不是 URL 作为键：同一 host 上不同路径的失败属同一根因。
 */
const nativeFetchFailureCounts = new Map<string, number>()
const warnedNativeFetchHosts = new Set<string>()
const warnedNativeRetryRecoveryHosts = new Set<string>()
const warnedFallbackHosts = new Set<string>()
const warnedFallbackFailureHosts = new Set<string>()
/**
 * 浏览器 fallback 失败后按 host 冷却，避免 CORS/CSP 拦截时每条请求都再走一遍
 * 浏览器通道重试（原生通道已重试 2 次，fallback 再重试只会放大失败延迟与日志噪声）。
 */
const FALLBACK_FAILURE_COOLDOWN_MS = 60_000
const fallbackCooldownUntilByHost = new Map<string, number>()

type RuntimeFetchCounterKey =
  | 'nativeAttempts'
  | 'nativeFailures'
  | 'nativeRetries'
  | 'nativeRetryRecoveries'
  | 'nativeExhausted'
  | 'cryptoTimeouts'
  | 'aborts'
  | 'browserFallbacks'
  | 'browserFallbackSuccesses'
  | 'browserFallbackFailures'
  | 'browserFallbackRetries'
  | 'browserFallbackSkipped'

const RUNTIME_FETCH_COUNTER_KEYS: readonly RuntimeFetchCounterKey[] = [
  'nativeAttempts',
  'nativeFailures',
  'nativeRetries',
  'nativeRetryRecoveries',
  'nativeExhausted',
  'cryptoTimeouts',
  'aborts',
  'browserFallbacks',
  'browserFallbackSuccesses',
  'browserFallbackFailures',
  'browserFallbackRetries',
  'browserFallbackSkipped'
]

export type RuntimeFetchCounters = Record<RuntimeFetchCounterKey, number>

export interface RuntimeFetchHostMetrics extends RuntimeFetchCounters {
  lastNativeError?: string
  lastFallbackError?: string
}

export interface RuntimeFetchMetricsSnapshot {
  totals: RuntimeFetchCounters
  hosts: Record<string, RuntimeFetchHostMetrics>
}

const runtimeFetchMetricsByHost = new Map<string, RuntimeFetchHostMetrics>()

function emptyCounters(): RuntimeFetchCounters {
  return {
    nativeAttempts: 0,
    nativeFailures: 0,
    nativeRetries: 0,
    nativeRetryRecoveries: 0,
    nativeExhausted: 0,
    cryptoTimeouts: 0,
    aborts: 0,
    browserFallbacks: 0,
    browserFallbackSuccesses: 0,
    browserFallbackFailures: 0,
    browserFallbackRetries: 0,
    browserFallbackSkipped: 0
  }
}

function metricsForHost(host: string): RuntimeFetchHostMetrics {
  let metrics = runtimeFetchMetricsByHost.get(host)
  if (!metrics) {
    metrics = emptyCounters()
    runtimeFetchMetricsByHost.set(host, metrics)
  }
  return metrics
}

/** 读取 URL 所属 host 的运行时计数器（不存在时惰性创建）。 */
export function metricsForUrl(url: string): RuntimeFetchHostMetrics {
  return metricsForHost(nativeFetchHostKey(url))
}

function sanitizeDiagnosticText(value: string): string {
  return value
    .replace(/access_token=[^&\s"'()]+/gi, 'access_token=***')
    .replace(/Authorization:\s*Bearer\s+\S+/gi, 'Authorization: Bearer ***')
    .slice(0, 240)
}

/** 提取并脱敏错误摘要，移除 access_token / Bearer 凭据后截断。 */
export function describeFetchError(error: unknown): string {
  return sanitizeDiagnosticText(String((error as { message?: unknown })?.message ?? error))
}

function metricsSummary(host: string, metrics: RuntimeFetchHostMetrics): string {
  return (
    `host=${host} nativeAttempts=${metrics.nativeAttempts} nativeFailures=${metrics.nativeFailures}` +
    ` nativeRetries=${metrics.nativeRetries} retryRecoveries=${metrics.nativeRetryRecoveries}` +
    ` nativeExhausted=${metrics.nativeExhausted} timeouts=${metrics.cryptoTimeouts} aborts=${metrics.aborts}` +
    ` fallbacks=${metrics.browserFallbacks} fallbackOk=${metrics.browserFallbackSuccesses}` +
    ` fallbackFail=${metrics.browserFallbackFailures} fallbackRetries=${metrics.browserFallbackRetries}` +
    ` fallbackSkipped=${metrics.browserFallbackSkipped}`
  )
}

/** 网络观测快照：汇总原生重试、超时、取消、浏览器 fallback 与冷却跳过次数（不含请求 URL/token） */
export function getRuntimeFetchMetrics(): RuntimeFetchMetricsSnapshot {
  const totals = emptyCounters()
  const hosts: Record<string, RuntimeFetchHostMetrics> = {}
  for (const [host, metrics] of runtimeFetchMetricsByHost) {
    hosts[host] = { ...metrics }
    for (const key of RUNTIME_FETCH_COUNTER_KEYS) {
      totals[key] += metrics[key]
    }
  }
  return { totals, hosts }
}

export type FetchEndpointKind = 'matrix' | 'vendor' | 'other'

/** 端点分类：用于观测与 fallback 语义判断，不介入 SDK 请求路由 */
export function classifyFetchEndpoint(url: string): FetchEndpointKind {
  if (url.includes(PREFIX_VENDOR_V1)) return 'vendor'
  if (url.includes(`${MATRIX_ROOT}/`)) return 'matrix'
  return 'other'
}

/** 提取 host 维度聚合键（含端口），非法 URL 原样返回。 */
export function nativeFetchHostKey(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** 读取 host 的 fallback 冷却截止时间戳（0 表示未冷却）。 */
export function getFallbackCooldownUntil(host: string): number {
  return fallbackCooldownUntilByHost.get(host) ?? 0
}

/** 浏览器 fallback 失败后按 host 进入冷却期。 */
export function startFallbackCooldown(host: string): void {
  fallbackCooldownUntilByHost.set(host, Date.now() + FALLBACK_FAILURE_COOLDOWN_MS)
}

/** 记录原生通道重试后恢复（每 host 首次 warn，后续降级 debug）。 */
export function logNativeRetryRecovery(url: string, attempt: number, error: unknown): void {
  const host = nativeFetchHostKey(url)
  const metrics = metricsForHost(host)
  if (warnedNativeRetryRecoveryHosts.has(host)) {
    logger.debug(
      `nativeFetch 重试恢复 ${metricsSummary(host, metrics)} attempts=${attempt} lastError=${describeFetchError(error)}`
    )
    return
  }
  warnedNativeRetryRecoveryHosts.add(host)
  logger.warn(
    `[网络观测] nativeFetch 瞬时失败后重试恢复（每 host 首次告警） attempts=${attempt} ${metricsSummary(host, metrics)} lastError=${describeFetchError(error)}`
  )
}

/** 记录原生通道失败后开始回退浏览器通道（每 host 一次）。 */
export function logFallbackStart(url: string, error: unknown): void {
  const host = nativeFetchHostKey(url)
  const metrics = metricsForHost(host)
  if (warnedFallbackHosts.has(host)) return
  warnedFallbackHosts.add(host)
  logger.warn(
    `Tauri native fetch failed, falling back to browser transport (endpoint=${classifyFetchEndpoint(url)}, ${metricsSummary(host, metrics)}): ${describeFetchError(error)}`
  )
}

/** 记录浏览器 fallback 失败并提示冷却（每 host 首次告警）。 */
export function logFallbackFailure(url: string, error: unknown): void {
  const host = nativeFetchHostKey(url)
  const metrics = metricsForHost(host)
  if (warnedFallbackFailureHosts.has(host)) {
    logger.debug(`浏览器 fallback 失败（host 已告警过，冷却期内跳过后续 fallback）: ${describeFetchError(error)}`)
    return
  }
  warnedFallbackFailureHosts.add(host)
  logger.warn(
    `浏览器 fallback 失败（常见原因：CORS 未放通或 CSP 拦截，host=${host} 暂停浏览器 fallback ${FALLBACK_FAILURE_COOLDOWN_MS / 1000}s）: ${describeFetchError(error)}; ${metricsSummary(host, metrics)}`
  )
}

/** 记录原生通道异常（每 host 首次 warn，后续降级 debug 并累计次数）。 */
export function warnNativeFetchFailure(url: string, error: unknown): void {
  const host = nativeFetchHostKey(url)
  const count = (nativeFetchFailureCounts.get(host) ?? 0) + 1
  nativeFetchFailureCounts.set(host, count)

  if (warnedNativeFetchHosts.has(host)) {
    logger.debug(`nativeFetch 抛出异常 for ${url} (host=${host} 累计 ${count} 次，已降为 debug): ${error}`)
    return
  }

  warnedNativeFetchHosts.add(host)
  logger.warn(`nativeFetch 抛出异常 for ${url}（同一 host 后续异常降为 debug）: ${error}`)
}

/** 测试用：清空告警节流、冷却与计数状态。 */
export function resetRuntimeFetchDiagnostics(): void {
  nativeFetchFailureCounts.clear()
  warnedNativeFetchHosts.clear()
  warnedNativeRetryRecoveryHosts.clear()
  warnedFallbackHosts.clear()
  warnedFallbackFailureHosts.clear()
  fallbackCooldownUntilByHost.clear()
  runtimeFetchMetricsByHost.clear()
}

if (typeof window !== 'undefined') {
  const metricsWindow = window as Window & {
    __TJG_RUNTIME_FETCH_METRICS__?: typeof getRuntimeFetchMetrics
  }
  metricsWindow.__TJG_RUNTIME_FETCH_METRICS__ = getRuntimeFetchMetrics
}
