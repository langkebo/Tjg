/**
 * Tauri 原生 HTTP 通道实现：凭据省略、VoIP 信令兼容、密钥类请求硬超时与有限重试。
 *
 * 由 `runtimeFetch.ts` 组合使用；不含浏览器 fallback 策略。
 */
import { fetch as nativeFetch } from '@tauri-apps/plugin-http'
import { applyClientProofHeaders } from '@/services/matrix/network/clientAuthProof'
import { resolveRequestUrl } from '@/services/matrix/network/clientProofFetchHandler'
import { isRetryableNativeFetchError } from '@/services/matrix/network/runtimeFetchErrors'
import {
  describeFetchError,
  logNativeRetryRecovery,
  metricsForUrl
} from '@/services/matrix/network/runtimeFetchObservability'
import { MATRIX_ROOT } from '@/services/matrix/paths/prefixes'
import { computeBackoffDelay, sleep } from '@/utils/backoff'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('RuntimeFetch')
const RELAXED_TLS_HOST_SUFFIXES = ['.test', '.localhost', '.local']

/** debug 构建连接本地自签名后端时，与 Rust 侧 relaxed_tls_target 保持一致地放开证书校验。 */
export function relaxedDevTlsTarget(url: string, debug = import.meta.env.TAURI_ENV_DEBUG === 'true'): boolean {
  if (!debug) return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    const { hostname } = parsed
    if (RELAXED_TLS_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return true
    if (hostname === 'localhost' || hostname === '[::1]') return true
    if (/^127(?:\.\d{1,3}){3}$/.test(hostname)) return true
    if (/^10(?:\.\d{1,3}){3}$/.test(hostname)) return true
    if (/^192\.168(?:\.\d{1,3}){2}$/.test(hostname)) return true
    return /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/.test(hostname)
  } catch {
    return false
  }
}

function withDevTlsOptions(url: string, init?: RequestInit): RequestInit | undefined {
  if (!relaxedDevTlsTarget(url)) return init
  return {
    ...init,
    danger: { acceptInvalidCerts: true, acceptInvalidHostnames: true }
  } as RequestInit
}
export const FETCH_RETRY_COUNT = 2
export const FETCH_RETRY_BASE_DELAY_MS = 200
/**
 * R-08：首次加密发送会同步等待 `/keys/claim`（建立 Olm 会话）与 `/sendToDevice`
 * （分发 Megolm 房间密钥）。原生通道在弱网/切网时可能长时间不返回，导致 SDK
 * `RoomEncryptor.currentEncryptionPromise` 永久 pending，后续重试全部排队卡在
 * encrypting。对密钥类请求加硬超时并主动 abort，让 SDK promise 失败后可以重新走
 * 加密流程（SDK 不可修改，超时必须落在 HTTP 边界）。
 */
const CRYPTO_CRITICAL_REQUEST_TIMEOUT_MS = 8000

/** 补齐 Tauri 原生 fetch 默认 `credentials: 'omit'`，避免携带系统凭据。 */
export function withOmittedCredentials(init?: RequestInit): RequestInit {
  return {
    ...init,
    credentials: init?.credentials ?? 'omit'
  }
}

/** 信令事件 JSON 包：字段随 SDK `m.call.*` 事件内容变化，这里只声明需要归一化的 `version` */
interface VoipSignalPayload {
  version?: unknown
  [key: string]: unknown
}

/**
 * synapse-rust 的 rtc 路由用 serde 把 `version` 严格反序列化为 `i32`，
 * 而 matrix-js-sdk 的信令事件（invite/answer/candidates/hangup）按
 * `VOIP_PROTO_VERSION` 发送字符串 `"1"`，服务端会一律返回 400 `M_BAD_JSON`。
 * SDK 以 tarball 固定、不允许就地修改，因此在 HTTP 边界把该字段归一化为数字。
 */
export function normalizeVoipSignalBody(url: string, init: RequestInit): RequestInit {
  if (!url.includes('/send/m.call.') || typeof init.body !== 'string') return init

  try {
    const payload = JSON.parse(init.body) as VoipSignalPayload
    if (typeof payload.version !== 'string') return init
    const version = Number(payload.version)
    if (!Number.isInteger(version)) return init
    return { ...init, body: JSON.stringify({ ...payload, version }) }
  } catch {
    return init
  }
}

/**
 * 把 dev 域名的 `/_matrix/**` 绝对 URL 改写到同源 Vite proxy。
 * 浏览器 dev 下回退 fetch 必须走 proxy，否则跨域直接失败。
 */
export function rewriteToDevProxyUrl(url: string): string {
  // Tauri 桌面端 dev 模式下 nativeFetch 偶发失败（resource id invalid），
  // 回退到浏览器 fetch 时需要走 Vite proxy 避免 CORS/自签名证书问题
  if (!import.meta.env.DEV) return url
  try {
    const parsed = new URL(url)
    // 只重写 matrix.test 等 dev 域名的 _matrix 请求
    if (
      parsed.pathname.startsWith(`${MATRIX_ROOT}/`) &&
      RELAXED_TLS_HOST_SUFFIXES.some((s) => parsed.hostname.endsWith(s))
    ) {
      return `${window.location.origin}${parsed.pathname}${parsed.search}`
    }
  } catch {
    // ignore
  }
  return url
}

/**
 * Tauri plugin-http 通过 Rust 资源表（resource id）管理在途请求：
 * `fetch` 返回 rid → signal abort 触发 `fetch_cancel(rid)` 丢弃资源 →
 * 随后的 `fetch_send(rid)` / `fetch_read_body(rid)` 会抛出 "resource id invalid"。
 * 插件自身在若干分支直接抛出普通 Error("Request cancelled")。
 *
 * 这两类错误本质是"请求已被主动取消"，不是网络故障：
 * - 不能回退到浏览器 fetch（会把 SDK 已放弃的请求重新发出去，产生幽灵重复请求）
 * - 必须归一化为 AbortError，否则 matrix-js-sdk 的 sync 循环会误判为网络异常并进入错误退避
 */
export function isSignalAborted(init?: RequestInit): boolean {
  return init?.signal?.aborted === true
}

/**
 * 判断错误是否来自 Tauri plugin-http 的"请求已被放弃"语义。
 * 两类典型报错：
 * - "The resource id <rid> is invalid."（abort 触发 fetch_cancel 丢弃资源后，
 *   插件在 fetch_send/fetch_read_body 阶段拿到失效 rid 抛出；注意中间夹着真实数字，
 *   不能简单用 includes('resource id invalid') 匹配）
 * - "Request cancelled"（插件在若干分支直接抛出的普通 Error）
 * 这类错误本质是请求已被主动取消（或插件自身资源表竞态），不是网络故障：
 * 应归一化为 AbortError，不回退浏览器 fetch、不重试。
 */
export function isTauriCancelError(error: unknown): boolean {
  const errorObj = error as { message?: unknown }
  const message = String(errorObj?.message ?? error).toLowerCase()
  return (message.includes('resource id') && message.includes('invalid')) || message.includes('request cancelled')
}

/** 构造标准 AbortError，供主动取消/超时路径统一抛出。 */
export function createAbortError(url: string): Error {
  if (typeof DOMException === 'function') {
    return new DOMException(`Request aborted: ${url}`, 'AbortError') as Error
  }
  const error = new Error(`Request aborted: ${url}`)
  error.name = 'AbortError'
  return error
}

function isCryptoCriticalRequest(url: string): boolean {
  return /\/(?:keys\/(?:claim|query|upload|backup)|sendToDevice\/)/.test(url)
}

/** 判断错误是否为密钥类请求硬超时（CryptoRequestTimeoutError）。 */
export function isCryptoRequestTimeoutError(error: unknown): boolean {
  return (error as { name?: unknown })?.name === 'CryptoRequestTimeoutError'
}

function createCryptoRequestTimeoutError(url: string): Error {
  const error = new Error(`nativeFetch timed out after ${CRYPTO_CRITICAL_REQUEST_TIMEOUT_MS}ms: ${url}`)
  error.name = 'CryptoRequestTimeoutError'
  return error
}

async function nativeFetchOnce(
  input: URL | RequestInfo,
  init: RequestInit | undefined,
  url: string
): Promise<Response> {
  const tlsInit = withDevTlsOptions(url, init)
  if (!isCryptoCriticalRequest(url)) {
    return nativeFetch(input as URL | Request | string, tlsInit)
  }
  const callerSignal = init?.signal ?? undefined
  if (callerSignal?.aborted) {
    throw createAbortError(url)
  }
  const controller = new AbortController()
  const forwardCallerAbort = () => controller.abort()
  callerSignal?.addEventListener('abort', forwardCallerAbort, { once: true })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, CRYPTO_CRITICAL_REQUEST_TIMEOUT_MS)
  try {
    return await nativeFetch(input as URL | Request | string, { ...tlsInit, signal: controller.signal })
  } catch (error) {
    if (timedOut) {
      metricsForUrl(url).cryptoTimeouts += 1
      logger.warn(`密钥类请求超时（${CRYPTO_CRITICAL_REQUEST_TIMEOUT_MS}ms），主动 abort: ${url}`)
      throw createCryptoRequestTimeoutError(url)
    }
    if (callerSignal?.aborted) {
      throw createAbortError(url)
    }
    throw error
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardCallerAbort)
  }
}

/** 注入 Client-Proof 并执行原生 fetch，可重试失败按指数退避重试，取消/密钥超时不重试。 */
export async function nativeFetchWithRetry(input: URL | RequestInfo, init: RequestInit | undefined): Promise<Response> {
  let lastError: unknown
  const url = resolveRequestUrl(input)
  const metrics = metricsForUrl(url)
  for (let attempt = 0; attempt <= FETCH_RETRY_COUNT; attempt++) {
    if (isSignalAborted(init)) {
      throw createAbortError(url)
    }
    metrics.nativeAttempts += 1
    try {
      const attemptInit = await applyClientProofHeaders(url, init, input)
      const response = await nativeFetchOnce(input, attemptInit, url)
      if (attempt > 0) {
        metrics.nativeRetryRecoveries += 1
        logNativeRetryRecovery(url, attempt + 1, lastError)
      }
      return response
    } catch (error) {
      lastError = error
      metrics.nativeFailures += 1
      metrics.lastNativeError = describeFetchError(error)
      if (isSignalAborted(init) || isTauriCancelError(error) || isCryptoRequestTimeoutError(error)) {
        throw error
      }
      if (attempt < FETCH_RETRY_COUNT && isRetryableNativeFetchError(error)) {
        metrics.nativeRetries += 1
        const delay = computeBackoffDelay({ baseDelayMs: FETCH_RETRY_BASE_DELAY_MS, attempt })
        logger.debug(`nativeFetch 失败，${delay}ms 后重试 (${attempt + 1}/${FETCH_RETRY_COUNT}): ${url}: ${error}`)
        await sleep(delay)
        continue
      }
      metrics.nativeExhausted += 1
      throw error
    }
  }
  metrics.nativeExhausted += 1
  throw lastError
}
