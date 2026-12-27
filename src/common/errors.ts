/**
 * §18.8.2 — AppError contract presented to UI.
 *
 * UI components (toast / inline / fullscreen / ErrorBoundary) consume ONLY
 * this discriminated union. Services are responsible for converting SDK /
 * transport / business-layer errors into an `AppError` via `toAppError()`
 * before they reach the UI layer.
 *
 * `toAppError()` is the single classification entry: Matrix errcodes are looked
 * up in `errorCodeMaps.ts` only. Reason/code judgement must read structured
 * fields (`errcode` / `httpStatus` / `error` or JSON payloads), never
 * `message.includes('<errcode>')` text matching.
 *
 * Telemetry de-dup key per §18.8.1: `(code, fingerprint, route, sdk_commit)`.
 * `fingerprint(err)` returns a stable short hash suitable for that tuple.
 *
 * 分类实现拆分在 `errorSemantics.ts`（`toAppError`）与 `errorInspection.ts`（结构化字段提取），
 * 本模块保留公共类型、展示辅助与 re-export 以维持既有导入路径。
 */

import type { ErrorCategory } from './errorCodeMaps'
import { type AnyErrorLike, extractErrorErrcode, extractErrorHttpStatus, isError } from './errorInspection'

export {
  extractErrorErrcode,
  extractErrorHttpStatus,
  extractErrorReason,
  isErrorReason,
  isHttpStatusError,
  isMatrixErrcode,
  resolveBurnAfterReadErrorI18nKey
} from './errorInspection'
export { toAppError } from './errorSemantics'

interface AppErrorClassification {
  /** 后端原始 errcode（未知错误码也原样保留，便于日志与工单定位）。 */
  errcode?: string | undefined
  /** 后端 HTTP 状态码（若可得）。 */
  httpStatus?: number | undefined
  /** 前端语义分类（auth / client_proof / origin / installation / …）。 */
  category?: ErrorCategory | undefined
  /** 是否建议重试（与 `kind === 'retryable'` 保持一致）。 */
  retryable?: boolean | undefined
}

export type AppErrorAuth = AppErrorClassification & {
  kind: 'auth'
  code: string
  recoverable: boolean
  message: string
  i18nKey?: string | undefined
}

export type AppErrorValidation = AppErrorClassification & {
  kind: 'validation'
  field?: string | undefined
  code: string
  message: string
  i18nKey?: string | undefined
}

export type AppErrorNotFound = AppErrorClassification & {
  kind: 'not_found'
  resource: string
  message: string
  i18nKey?: string | undefined
}

export type AppErrorRetryable = AppErrorClassification & {
  kind: 'retryable'
  retryAfterMs?: number | undefined
  message: string
  /** Source code (M_LIMIT_EXCEEDED, NetworkError, TimeoutError, …) for telemetry. */
  code?: string
  i18nKey?: string | undefined
}

export type AppErrorFatal = AppErrorClassification & {
  kind: 'fatal'
  code: string
  message: string
  correlationId: string
  i18nKey?: string | undefined
}

export type AppError = AppErrorAuth | AppErrorValidation | AppErrorNotFound | AppErrorRetryable | AppErrorFatal

export interface ToAppErrorOptions {
  resource?: string
  field?: string
  /** 调用场景；登录场景下 M_FORBIDDEN 展示「用户名或密码错误」而非笼统的权限不足。 */
  context?: 'login'
}

/**
 * Compact stable fingerprint per §18.8.1. Uses `(name, code, first line of
 * message)` so that identical SDK errors from different call sites collapse
 * but different error shapes stay distinct. Not cryptographic — fit for
 * de-dup only.
 */
export function fingerprint(err: unknown): string {
  if (!isError(err)) return `raw:${String(err).slice(0, 60)}`
  const e = err as AnyErrorLike
  const name = e.name || 'Error'
  const code = extractErrorErrcode(e) || String(extractErrorHttpStatus(e) ?? e.details?.category ?? '')
  const messageHead = (e.message || '').split('\n')[0].slice(0, 80)
  return `${name}:${code}:${messageHead}`
}

/**
 * 展示用文案：`i18nKey` 能翻译出「非 key 本身」的文案时优先使用，否则回落 `message`。
 *
 * 纯函数，`translate` 由调用方注入（生产走 vue-i18n 全局 composer），无需挂载 UI 即可测试。
 * 回落条件保证既有展示行为不变：无 `i18nKey`、key 未注册（`translate` 原样回吐 key）、
 * 翻译结果为空串时，展示的仍是原始 `message`。
 *
 * @param err 已分类的应用错误
 * @param translate key → 文案 的翻译函数；key 不存在时必须原样返回 key
 */
export function resolveDisplayMessage(err: AppError, translate: (key: string) => string): string {
  if (err.i18nKey) {
    const localized = translate(err.i18nKey)
    if (localized && localized !== err.i18nKey) return localized
  }
  return err.message
}

export function isRetryable(err: AppError): err is AppErrorRetryable {
  return err.kind === 'retryable'
}

export function isAuthError(err: AppError): err is AppErrorAuth {
  return err.kind === 'auth'
}
