/**
 * 结构化错误检查工具：只读取 `errcode` / `httpStatus` / `error` 等结构化字段，
 * 以及 SDK/历史 HTTPError 拼进 message 的 JSON 响应体，不做 message 子串匹配。
 *
 * 由 `errors.ts` re-export，调用方仍从 `@/common/errors` 导入。
 */

import { BURN_AFTER_READ_REASON_I18N_KEYS } from './errorCodeMaps'

export type AnyErrorLike = Error & {
  errcode?: string
  errorCode?: string
  code?: string
  error?: string
  httpStatus?: number
  statusCode?: number
  retryAfter?: number
  data?: {
    error?: string
    errcode?: string
    httpStatus?: number
    statusCode?: number
    retry_after_ms?: number
  }
  retry_after_ms?: number
  details?: { category?: string; url?: string; retryAfterMs?: number }
  field?: string
  resource?: string
}

export function isError(x: unknown): x is Error {
  return x instanceof Error || (typeof x === 'object' && x !== null && 'message' in x)
}

/** 从 message 中提取结构化 JSON 对象（SDK/历史 HTTPError 会把响应体拼进 message）。 */
function parseMessageJson(message: string | undefined): Record<string, unknown> | undefined {
  if (!message) return undefined
  const match = message.match(/\{[\s\S]*\}/)
  if (!match) return undefined
  try {
    const parsed: unknown = JSON.parse(match[0])
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 提取错误码：SDK `.10` 的 `SdkError` 同时暴露 `errorCode` 与非枚举别名 `errcode`，
 * 兼容手工构造/历史 HTTPError 形态（`errcode` / `data.errcode` / message 内 JSON）。
 * 只读结构化字段，不做 message 子串匹配。
 */
export function extractErrorErrcode(err: unknown): string | undefined {
  if (err == null) return undefined
  if (typeof err === 'string') {
    const parsed = parseMessageJson(err)
    return typeof parsed?.errcode === 'string' ? parsed.errcode : undefined
  }
  if (typeof err !== 'object') return undefined
  const e = err as AnyErrorLike
  const fromFields = e.errcode || e.errorCode || e.data?.errcode
  if (fromFields) return fromFields
  const parsed = parseMessageJson(typeof e.message === 'string' ? e.message : undefined)
  return typeof parsed?.errcode === 'string' ? parsed.errcode : undefined
}

/** 提取 HTTP 状态码：`SdkError` 用 `statusCode`（别名为 `httpStatus`），兼容历史与 JSON 形态。 */
export function extractErrorHttpStatus(err: unknown): number | undefined {
  if (err == null) return undefined
  if (typeof err === 'string') {
    const parsed = parseMessageJson(err)
    const status = parsed?.httpStatus ?? parsed?.statusCode
    return typeof status === 'number' ? status : undefined
  }
  if (typeof err !== 'object') return undefined
  const e = err as AnyErrorLike
  const fromFields = e.httpStatus ?? e.statusCode ?? e.data?.httpStatus ?? e.data?.statusCode
  if (typeof fromFields === 'number') return fromFields
  const parsed = parseMessageJson(typeof e.message === 'string' ? e.message : undefined)
  const status = parsed?.httpStatus ?? parsed?.statusCode
  return typeof status === 'number' ? status : undefined
}

/** 提取后端结构化原因码/原因文本（`error` 字段，兼容 `data.error` 与 message 内 JSON）。 */
export function extractErrorReason(err: unknown): string | undefined {
  if (err == null) return undefined
  if (typeof err === 'string') {
    const parsed = parseMessageJson(err)
    return typeof parsed?.error === 'string' ? parsed.error : undefined
  }
  if (typeof err !== 'object') return undefined
  const e = err as AnyErrorLike
  if (typeof e.error === 'string' && e.error) return e.error
  if (typeof e.data?.error === 'string' && e.data.error) return e.data.error
  const parsed = parseMessageJson(typeof e.message === 'string' ? e.message : undefined)
  return typeof parsed?.error === 'string' ? parsed.error : undefined
}

function extractBurnAfterReadReason(err: AnyErrorLike): string | undefined {
  const reason = extractErrorReason(err)
  if (reason) return reason
  // K-38：部分调用方/旧服务端把原因码直接放进 errcode 字段
  if (err.errcode && BURN_AFTER_READ_REASON_I18N_KEYS.has(err.errcode)) return err.errcode
  return undefined
}

function matchesCandidate(value: string | undefined, candidates: string | readonly string[]): boolean {
  if (!value) return false
  return typeof candidates === 'string' ? value === candidates : candidates.includes(value)
}

/** 结构化 errcode 判定：只读 errcode/data.errcode/JSON 字段，不匹配 message 文本。 */
export function isMatrixErrcode(err: unknown, candidates: string | readonly string[]): boolean {
  return matchesCandidate(extractErrorErrcode(err), candidates)
}

/** 结构化 HTTP 状态码判定：只读 httpStatus/statusCode/JSON 字段。 */
export function isHttpStatusError(err: unknown, candidates: number | readonly number[]): boolean {
  const status = extractErrorHttpStatus(err)
  if (typeof status !== 'number') return false
  return typeof candidates === 'number' ? status === candidates : candidates.includes(status)
}

/** 结构化原因码判定：只读 error/data.error/JSON 字段以及 errcode 精确匹配。 */
export function isErrorReason(err: unknown, candidates: string | readonly string[]): boolean {
  if (err == null) return false
  if (typeof err !== 'object') return false
  const e = err as AnyErrorLike
  if (matchesCandidate(extractErrorReason(e), candidates)) return true
  return matchesCandidate(e.errcode, candidates) || matchesCandidate(e.data?.errcode, candidates)
}

export function resolveBurnAfterReadErrorI18nKey(err: unknown): string | undefined {
  if (err == null || typeof err !== 'object') return undefined
  const reason = extractBurnAfterReadReason(err as AnyErrorLike)
  return reason ? BURN_AFTER_READ_REASON_I18N_KEYS.get(reason) : undefined
}

export function extractRetryAfterMs(err: AnyErrorLike): number | undefined {
  return err.retry_after_ms ?? err.retryAfter ?? err.data?.retry_after_ms
}

export function newCorrelationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `corr-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
}
