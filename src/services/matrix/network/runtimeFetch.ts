/**
 * 运行时感知的 fetch 组合：原生通道（重试/超时）→ 浏览器 fallback（冷却/代理重写）→
 * 客户端 Proof 处理与限流拦截器。观测、原生通道与错误辅助拆分在同目录子模块中。
 */

import { createRateLimitedFetch } from '@/services/matrix/MatrixRateLimitInterceptor'
import {
  applyClientProofHeaders,
  isClientProofBrowserFallbackForbidden
} from '@/services/matrix/network/clientAuthProof'
import { resolveRequestUrl, wrapWithClientProofHandling } from '@/services/matrix/network/clientProofFetchHandler'
import {
  isExpectedNonSuccess,
  isRetryableNetworkError,
  markNetworkError
} from '@/services/matrix/network/runtimeFetchErrors'
import {
  createAbortError,
  FETCH_RETRY_BASE_DELAY_MS,
  FETCH_RETRY_COUNT,
  isCryptoRequestTimeoutError,
  isSignalAborted,
  isTauriCancelError,
  nativeFetchWithRetry,
  normalizeVoipSignalBody,
  rewriteToDevProxyUrl,
  withOmittedCredentials
} from '@/services/matrix/network/runtimeFetchNative'
import {
  describeFetchError,
  getFallbackCooldownUntil,
  logFallbackFailure,
  logFallbackStart,
  metricsForUrl,
  nativeFetchHostKey,
  resetRuntimeFetchDiagnostics,
  startFallbackCooldown,
  warnNativeFetchFailure
} from '@/services/matrix/network/runtimeFetchObservability'
import {
  __resetSessionInvalidNotifierForTests,
  extractAccessToken,
  notifySessionInvalid
} from '@/services/matrix/network/sessionInvalidNotifier'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { computeBackoffDelay, sleep } from '@/utils/backoff'
import { createLogger } from '@/utils/Logger'

export { isExpectedNonSuccess } from '@/services/matrix/network/runtimeFetchErrors'
export type {
  FetchEndpointKind,
  RuntimeFetchCounters,
  RuntimeFetchHostMetrics,
  RuntimeFetchMetricsSnapshot
} from '@/services/matrix/network/runtimeFetchObservability'
export {
  classifyFetchEndpoint,
  getRuntimeFetchMetrics
} from '@/services/matrix/network/runtimeFetchObservability'

const logger = createLogger('RuntimeFetch')

/**
 * 浏览器 fallback 语义（O-3）：
 * - Tauri 运行时主通道恒为 nativeFetch（瞬时失败先原地重试 2 次，200/400ms 退避）；
 * - 仅当请求是 http(s) 且 WebView 提供 browser fetch 时，才允许作为最后兜底；
 * - 跨源 Matrix API 能否走通取决于服务端 CORS（synapse-rust 已为 `http://tauri.localhost`
 *   放通）与 WebView CSP；一旦 fallback 失败按 host 冷却 60s，直接返回原生错误，
 *   避免 CORS/CSP 拦截时对每条请求重复尝试并产生日志噪声。
 */
function shouldUseBrowserFallback(url: string): boolean {
  // app_only 生产包禁止降级到浏览器 fetch（浏览器环境本身已由启动门禁拦截）
  if (isClientProofBrowserFallbackForbidden()) return false
  return /^https?:\/\//i.test(url) && typeof globalThis.fetch === 'function'
}

/**
 * 带重试的 fetch 包装器：仅对网络级错误重试，HTTP 4xx/5xx 不重试
 */
async function fetchWithRetry(
  fetchFn: typeof globalThis.fetch,
  input: URL | RequestInfo,
  init: RequestInit | undefined,
  retries: number = FETCH_RETRY_COUNT,
  onRetry?: () => void,
  prepareInit?: () => Promise<RequestInit | undefined>
): Promise<Response> {
  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (isSignalAborted(init)) {
      throw createAbortError(resolveRequestUrl(input))
    }
    try {
      const attemptInit = prepareInit ? await prepareInit() : init
      const response = await fetchFn(input, attemptInit)
      return response
    } catch (error) {
      lastError = error
      // 请求已被主动取消：立即归一化为 AbortError，不再退避重试
      if (isSignalAborted(init)) {
        throw createAbortError(resolveRequestUrl(input))
      }
      if (attempt < retries && isRetryableNetworkError(error)) {
        onRetry?.()
        const delay = computeBackoffDelay({ baseDelayMs: FETCH_RETRY_BASE_DELAY_MS, attempt })
        logger.warn(`fetch 失败，${delay}ms 后重试 (${attempt + 1}/${retries}): ${resolveRequestUrl(input)}`)
        await sleep(delay)
        continue
      }
      throw error
    }
  }
  throw lastError
}

function createTauriFetchWithBrowserFallback(): typeof globalThis.fetch {
  return (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = resolveRequestUrl(input)
    const normalizedInit = normalizeVoipSignalBody(url, withOmittedCredentials(init))

    if (isSignalAborted(init)) {
      metricsForUrl(url).aborts += 1
      throw createAbortError(url)
    }

    try {
      const response = await nativeFetchWithRetry(input, normalizedInit)
      // 访客能力探测：未鉴权 GET /account/guest 期望 401/403 —— 能回这两个状态恰说明
      // 端点存在，MatrixAuthService.getGuestSupport() 已按「支持访客」处理。
      // 登录页挂载即触发一次，不应记成异常告警。
      const isGuestCapabilityProbe =
        (response.status === 401 || response.status === 403) && url.includes('/account/guest')
      if (isGuestCapabilityProbe) {
        logger.debug(`nativeFetch GET ${url} -> ${response.status} (guest capability probe, expected)`)
      } else if (!response.ok && !isExpectedNonSuccess(url, response.status)) {
        const method = normalizedInit?.method || 'GET'
        // 429 需要区分来源以便排查：Rust 限流中间件会带 x-ratelimit-remaining 头，
        // nginx limit_req 的 429 没有该头；retry-after 反映服务端建议的退避时长
        if (response.status === 429) {
          const retryAfter = response.headers.get('retry-after')
          const remaining = response.headers.get('x-ratelimit-remaining')
          logger.warn(
            `nativeFetch ${method} ${url} -> 429 (retry-after: ${retryAfter ?? 'n/a'}s, x-ratelimit-remaining: ${remaining ?? 'n/a'})`
          )
        } else {
          logger.warn(`nativeFetch ${method} ${url} -> ${response.status}`)
        }
      }
      notifySessionInvalid(url, response, extractAccessToken(url, input, normalizedInit))
      return response
    } catch (error) {
      // Tauri plugin-http 在请求被主动取消（SDK 显式 abort 或插件自身资源表竞态）时，
      // 会抛出 "resource id invalid" / "Request cancelled"。这类错误的本质是请求已被放弃，
      // 不是网络故障：归一化为 AbortError，且不回退浏览器 fetch、不重试
      // （否则会重放 SDK 已放弃的 /sync 长轮询，产生幽灵重复请求）。
      // 注意：不能仅依赖 init.signal.aborted —— 当取消由插件资源表竞态引发、或 /sync 长轮询
      // 在自激循环里被挤掉时，JS 信号未必被置位，必须按错误内容识别。
      const metrics = metricsForUrl(url)
      if (isSignalAborted(init) || isTauriCancelError(error)) {
        metrics.aborts += 1
        throw createAbortError(url)
      }
      if (isCryptoRequestTimeoutError(error)) {
        throw error
      }

      warnNativeFetchFailure(url, error)
      if (!shouldUseBrowserFallback(url)) {
        throw markNetworkError(error)
      }
      const host = nativeFetchHostKey(url)
      const now = Date.now()
      const cooldownUntil = getFallbackCooldownUntil(host)
      if (cooldownUntil > now) {
        metrics.browserFallbackSkipped += 1
        logger.debug(`浏览器 fallback 处于冷却期（剩余 ${cooldownUntil - now}ms），跳过并返回原生错误: ${url}`)
        throw markNetworkError(error)
      }
      metrics.browserFallbacks += 1
      logFallbackStart(url, error)

      // 回退到浏览器 fetch 时重写 dev 域名 URL 为 Vite proxy URL，避免 CORS/SSL 问题
      const fallbackInput = import.meta.env.DEV ? rewriteToDevProxyUrl(url) : input
      const fallbackInit = normalizeVoipSignalBody(url, withOmittedCredentials(init))

      try {
        // 对网络级错误（如 ERR_CONNECTION_REFUSED）进行有限重试
        const fallbackUrl = resolveRequestUrl(fallbackInput)
        const fallbackResponse = await fetchWithRetry(
          globalThis.fetch,
          fallbackInput,
          fallbackInit,
          FETCH_RETRY_COUNT,
          () => {
            metrics.browserFallbackRetries += 1
          },
          () => applyClientProofHeaders(fallbackUrl, fallbackInit, fallbackInput)
        )
        metrics.browserFallbackSuccesses += 1
        notifySessionInvalid(url, fallbackResponse, extractAccessToken(url, fallbackInput, fallbackInit))
        return fallbackResponse
      } catch (fallbackError) {
        if (isSignalAborted(init) || (fallbackError as { name?: unknown })?.name === 'AbortError') {
          metrics.aborts += 1
          throw fallbackError
        }
        metrics.browserFallbackFailures += 1
        metrics.lastFallbackError = describeFetchError(fallbackError)
        startFallbackCooldown(host)
        logFallbackFailure(url, fallbackError)
        throw markNetworkError(fallbackError)
      }
    }
  }) as typeof globalThis.fetch
}

/**
 * 获取运行时感知的 fetch 实现。
 *
 * Tauri 环境下使用原生 HTTP 通道（失败回退浏览器 fetch），浏览器环境直接使用
 * 全局 fetch；两者均会省略凭据、上报会话失效，并包裹限流拦截器。
 *
 * @returns 可直接交给 matrix-js-sdk 使用的 fetch 函数
 */
export function getRuntimeAwareFetch(): typeof globalThis.fetch {
  let baseFetch: typeof globalThis.fetch

  if (hasTauriRuntime()) {
    baseFetch = createTauriFetchWithBrowserFallback()
  } else {
    baseFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = resolveRequestUrl(input)
      const prepared = await applyClientProofHeaders(url, init, input)
      try {
        const response = await globalThis.fetch(input, withOmittedCredentials(prepared))
        notifySessionInvalid(url, response, extractAccessToken(url, input, init))
        return response
      } catch (error) {
        if (isSignalAborted(prepared) || (error as { name?: unknown })?.name === 'AbortError') {
          throw error
        }
        throw markNetworkError(error)
      }
    }) as typeof globalThis.fetch
  }

  return createRateLimitedFetch(wrapWithClientProofHandling(baseFetch))
}

/**
 * 返回运行时感知 fetch 的便捷入口。
 *
 * 无论是否处于 Tauri 运行时均返回带限流的 fetch（非 Tauri 环境也避免使用 SDK
 * 默认实现可能带来的超时/中止问题）。
 *
 * @returns 运行时感知的 fetch 函数
 */
export function getRuntimeAwareFetchFn(): typeof globalThis.fetch | undefined {
  if (!hasTauriRuntime()) {
    // 非 Tauri 环境也返回带限流的 browser fetch，避免 SDK 使用可能超时/中止的默认实现
    return getRuntimeAwareFetch()
  }

  return getRuntimeAwareFetch()
}

export function __resetRuntimeFetchWarningForTests(): void {
  resetRuntimeFetchDiagnostics()
  __resetSessionInvalidNotifierForTests()
}
