/**
 * Runtime fetch 错误语义辅助：网络错误结构化标记、可重试判定与预期非 2xx 分类。
 *
 * 由 `runtimeFetch.ts` re-export，调用方仍从 `runtimeFetch` 导入。
 */
import { PREFIX_VENDOR_V1 } from '@/services/matrix/paths/prefixes'

/** 传输层附加的结构化错误详情（`toAppError` 只读这些字段，不做 message 文本匹配）。 */
interface NetworkErrorDetails {
  category?: string
  url?: string
  retryAfterMs?: number
}

interface MarkableNetworkError {
  name?: unknown
  details?: unknown
}

/**
 * 配置类错误（capability scope / 证书 / 非法 URL）：重试不会改变结果，也不属于可重试网络错误。
 */
function isNativeFetchConfigError(error: unknown): boolean {
  const message = String((error as { message?: unknown })?.message ?? error).toLowerCase()
  return (
    message.includes('not allowed on the configured scope') ||
    message.includes('scope') ||
    message.includes('certificate') ||
    message.includes('invalid url')
  )
}

/**
 * 给传输层抛出的网络错误打结构化标记（`details.category = 'network_error'`），
 * 让 `toAppError` 只读结构化字段即可识别为可重试网络错误，不依赖 message 文本匹配。
 * 已归一化的取消/TLS/超时错误、配置类错误与已带 category 的错误保持原样。
 */
export function markNetworkError(error: unknown): unknown {
  if (!error || typeof error !== 'object') return error
  const target = error as MarkableNetworkError
  if (
    target.name === 'AbortError' ||
    target.name === 'TlsError' ||
    target.name === 'TimeoutError' ||
    target.name === 'CryptoRequestTimeoutError'
  ) {
    return error
  }
  // 配置类错误（scope / certificate / invalid url）不可重试，不能标记为 network_error
  if (isNativeFetchConfigError(error)) return error
  const details: NetworkErrorDetails =
    target.details && typeof target.details === 'object' ? (target.details as NetworkErrorDetails) : {}
  if (typeof details.category === 'string' && details.category.length > 0) return error
  try {
    target.details = { ...details, category: 'network_error' }
  } catch {
    // 冻结/不可扩展的错误对象保持原样，由 toAppError 兜底分类
  }
  return error
}

/**
 * 判断错误是否为可重试的网络错误（连接拒绝、超时、网络中断等）
 * HTTP 状态码错误（4xx/5xx）不属于此类，不应重试
 */
export function isRetryableNetworkError(error: unknown): boolean {
  if (!error) return false
  const errorObj = error as { message?: unknown }
  const message = String(errorObj?.message ?? error).toLowerCase()
  return (
    message.includes('failed to fetch') ||
    message.includes('network error') ||
    message.includes('err_connection_refused') ||
    message.includes('err_connection_reset') ||
    message.includes('err_internet_disconnected') ||
    message.includes('timeout') ||
    message.includes('aborted')
  )
}

/**
 * 判断原生通道异常是否值得原地重试。
 * 配置类错误（scope/certificate 等）重试不会改变结果，直接走原有降级链。
 */
export function isRetryableNativeFetchError(error: unknown): boolean {
  return !isNativeFetchConfigError(error)
}

/**
 * 判断非 2xx 响应是否属于「预期结果」，从而不按异常告警记录。
 *
 * 这些状态码都是调用方已按正常分支处理的探测/权限结论，记 WARN 只会掩盖真正的问题：
 * - 404：Matrix 端点或资源不存在（含能力探测），调用方按缺失处理；
 * - presence 403：未与目标用户共享房间，MatrixPresenceService 已返回 offline；
 * - /account/guest 401/403：访客能力探测，登录页挂载即触发一次；
 * - admin whoami 403：非管理员用户的常态（普通用户都会访问一次）；
 * - vendor 扩展 + limit=0 的 400/404：EndpointCapabilityService 的能力探测结论。
 */
export function isExpectedNonSuccess(url: string, status: number): boolean {
  if (status === 404) return true
  if (status === 403 && url.includes('/presence/')) return true
  if ((status === 401 || status === 403) && url.includes('/account/guest')) return true
  if (status === 403 && url.includes('/admin/v1/whoami')) return true
  if (status === 400 && url.includes(PREFIX_VENDOR_V1) && url.includes('limit=0')) return true
  return false
}
