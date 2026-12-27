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
 */

import {
  BURN_AFTER_READ_REASON_I18N_KEYS,
  type ErrorCategory,
  I18N_KEY_MAP,
  lookupMatrixErrorRule
} from './errorCodeMaps'
import { AppException, ErrorType } from './exception'
import { notImplementedError, resolveUnknownErrcodeSemantics } from './matrixUnknownSemantics'
import { mapSdkTypedError } from './sdkErrorMapping'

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

type AnyErrorLike = Error & {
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

function isError(x: unknown): x is Error {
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

function extractRetryAfterMs(err: AnyErrorLike): number | undefined {
  return err.retry_after_ms ?? err.retryAfter ?? err.data?.retry_after_ms
}

function newCorrelationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `corr-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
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

export function toAppError(err: unknown, options: ToAppErrorOptions = {}): AppError {
  if (err == null) {
    return {
      kind: 'fatal',
      code: 'UNKNOWN',
      message: 'Unknown error',
      correlationId: newCorrelationId(),
      i18nKey: 'error.matrix.unknown',
      category: 'unknown',
      retryable: false
    }
  }

  // Already an AppError (idempotency).
  if (typeof err === 'object' && err !== null && 'kind' in err) {
    const candidate = err as { kind?: string }
    if (
      candidate.kind === 'auth' ||
      candidate.kind === 'validation' ||
      candidate.kind === 'not_found' ||
      candidate.kind === 'retryable' ||
      candidate.kind === 'fatal'
    ) {
      return err as AppError
    }
  }

  const e = (typeof err === 'object' && err !== null ? err : new Error(String(err))) as AnyErrorLike
  const errcode = extractErrorErrcode(e)
  const httpStatus = extractErrorHttpStatus(e)
  const retryAfterMs = extractRetryAfterMs(e)
  const name = e.name
  const detailsCategory = e.details?.category

  // 1. AppException funnel — map ErrorType → AppError kind.
  if (err instanceof AppException) {
    return appExceptionToAppError(err, options)
  }

  // 2. Transport-level errors from runtimeFetch.
  if (name === 'TlsError' || detailsCategory === 'tls_error') {
    return {
      kind: 'fatal',
      code: 'TLS_ERROR',
      message: e.message,
      correlationId: newCorrelationId(),
      category: 'network',
      retryable: false
    }
  }
  if (name === 'NetworkError' || detailsCategory === 'network_error') {
    return {
      kind: 'retryable',
      code: 'NETWORK_ERROR',
      message: e.message,
      i18nKey: 'error.matrix.network',
      category: 'network',
      retryable: true
    }
  }
  if (name === 'TimeoutError' || detailsCategory === 'timeout') {
    return {
      kind: 'retryable',
      code: 'TIMEOUT',
      message: e.message,
      i18nKey: 'error.matrix.timeout',
      category: 'network',
      retryable: true
    }
  }
  if (name === 'AbortError' || detailsCategory === 'abort') {
    return {
      kind: 'retryable',
      code: 'ABORT',
      message: e.message,
      category: 'network',
      retryable: true
    }
  }

  // 3. Matrix-level errcode.

  // K-38：阅后即焚准入失败（403 + 具体原因码）必须先于通用 M_FORBIDDEN 分支处理，
  // 否则会被吞成笼统的「权限不足」，用户无法得知实际未满足的准入条件。
  const burnI18nKey = resolveBurnAfterReadErrorI18nKey(e)
  if (burnI18nKey) {
    return {
      kind: 'auth',
      code: errcode || 'M_FORBIDDEN',
      recoverable: false,
      message: e.message || burnI18nKey,
      i18nKey: burnI18nKey,
      errcode,
      httpStatus,
      category: 'auth',
      retryable: false
    }
  }

  // BE-7：M_UNKNOWN 按 HTTP 状态消歧（与后端 M_UNKNOWN_MEANINGS 同口径）
  const unknown = resolveUnknownErrcodeSemantics(errcode, httpStatus, e.message)
  if (unknown?.kind === 'validation') {
    return {
      ...unknown,
      errcode,
      httpStatus,
      category: 'validation',
      retryable: false
    }
  }
  if (unknown) {
    return {
      ...notImplementedError(unknown.message, newCorrelationId()),
      errcode,
      httpStatus,
      category: 'server',
      retryable: false
    }
  }

  if (errcode === 'M_LIMIT_EXCEEDED' || httpStatus === 429) {
    return {
      kind: 'retryable',
      code: 'M_LIMIT_EXCEEDED',
      retryAfterMs,
      message: e.message || 'Rate limited',
      i18nKey: I18N_KEY_MAP.get('M_LIMIT_EXCEEDED'),
      errcode,
      httpStatus,
      category: 'rate_limit',
      retryable: true
    }
  }

  const rule = lookupMatrixErrorRule(errcode)
  if (rule) {
    // 登录场景：M_FORBIDDEN 语义是用户名/密码错误，而非笼统的权限不足
    if (options.context === 'login' && rule.errcode === 'M_FORBIDDEN') {
      return {
        kind: 'auth',
        code: rule.errcode,
        recoverable: false,
        message: e.message || rule.errcode,
        i18nKey: 'error.matrix.invalid_credentials',
        errcode,
        httpStatus,
        category: 'auth',
        retryable: false
      }
    }
    switch (rule.kind) {
      case 'auth':
        return {
          kind: 'auth',
          code: rule.errcode,
          recoverable: rule.recoverable ?? false,
          message: e.message || rule.errcode,
          i18nKey: rule.i18nKey,
          errcode,
          httpStatus,
          category: rule.category,
          retryable: rule.retryable
        }
      case 'validation':
        return {
          kind: 'validation',
          field: options.field ?? e.field,
          code: rule.errcode,
          message: e.message || rule.errcode,
          i18nKey: rule.i18nKey,
          errcode,
          httpStatus,
          category: rule.category,
          retryable: rule.retryable
        }
      case 'not_found':
        return {
          kind: 'not_found',
          resource: options.resource ?? e.resource ?? 'resource',
          message: e.message || 'Not found',
          i18nKey: rule.i18nKey,
          errcode,
          httpStatus,
          category: rule.category,
          retryable: rule.retryable
        }
      case 'retryable':
        return {
          kind: 'retryable',
          code: rule.errcode,
          retryAfterMs,
          message: e.message || rule.errcode,
          i18nKey: rule.i18nKey,
          errcode,
          httpStatus,
          category: rule.category,
          retryable: rule.retryable
        }
      case 'fatal':
        return {
          kind: 'fatal',
          code: rule.errcode,
          message: e.message || rule.errcode,
          correlationId: newCorrelationId(),
          i18nKey: rule.i18nKey,
          errcode,
          httpStatus,
          category: rule.category,
          retryable: rule.retryable
        }
    }
  }

  // 非规则的 Matrix errcode：M_NOT_FOUND 系列按规范码兜底，映射表外的未知码落到 unknown。
  if (errcode === 'M_NOT_FOUND' || errcode === 'M_THREEPID_NOT_FOUND' || httpStatus === 404) {
    return {
      kind: 'not_found',
      resource: options.resource ?? e.resource ?? 'resource',
      message: e.message || 'Not found',
      // SDK `.10` 的 NotFoundError 合成码为 `NOT_FOUND`，不在映射表中，
      // 需回落到 `M_NOT_FOUND` 的文案 key，避免展示原始英文。
      i18nKey: I18N_KEY_MAP.get(errcode ?? '') ?? I18N_KEY_MAP.get('M_NOT_FOUND'),
      errcode,
      httpStatus,
      category: 'not_found',
      retryable: false
    }
  }

  // 3.5 SDK typed errors（`.10` 起公开 API 统一抛 `SdkError` 子类），见 sdkErrorMapping.ts。
  const sdkMapped = mapSdkTypedError({
    name,
    errcode,
    httpStatus,
    retryAfterMs,
    field: e.field,
    resource: e.resource,
    message: e.message,
    options
  })
  if (sdkMapped) return sdkMapped

  // 4. HTTP status tail.
  if (httpStatus === 401) {
    return {
      kind: 'auth',
      code: 'UNAUTHORIZED',
      recoverable: true,
      message: e.message || 'Unauthorized',
      i18nKey: I18N_KEY_MAP.get('M_UNKNOWN_TOKEN'),
      errcode,
      httpStatus,
      category: 'auth',
      retryable: false
    }
  }
  if (httpStatus === 403) {
    const isLogin = options.context === 'login'
    return {
      kind: 'auth',
      code: 'FORBIDDEN',
      recoverable: false,
      message: e.message || 'Forbidden',
      i18nKey: isLogin ? 'error.matrix.invalid_credentials' : I18N_KEY_MAP.get('M_FORBIDDEN'),
      errcode,
      httpStatus,
      category: 'auth',
      retryable: false
    }
  }
  if (typeof httpStatus === 'number' && httpStatus >= 500 && httpStatus < 600) {
    return {
      kind: 'retryable',
      code: `HTTP_${httpStatus}`,
      message: e.message || 'Server error',
      i18nKey: 'error.matrix.server_unavailable',
      errcode,
      httpStatus,
      category: 'server',
      retryable: true
    }
  }

  // 5. Fallback — unknown Matrix errcode / unclassified error: keep the original
  // errcode for telemetry and surface the generic unknown copy.
  return {
    kind: 'fatal',
    code: errcode || name || 'UNKNOWN',
    message: e.message || 'Unknown error',
    correlationId: newCorrelationId(),
    i18nKey: 'error.matrix.unknown',
    errcode,
    httpStatus,
    category: 'unknown',
    retryable: false
  }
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

function appExceptionToAppError(err: AppException, options: ToAppErrorOptions): AppError {
  switch (err.type) {
    case ErrorType.Authentication:
    case ErrorType.TokenExpired:
    case ErrorType.TokenInvalid:
      return {
        kind: 'auth',
        code: err.type,
        recoverable: err.type !== ErrorType.TokenInvalid,
        message: err.message,
        category: 'auth',
        retryable: false
      }
    case ErrorType.Validation:
      return {
        kind: 'validation',
        field: options.field,
        code: err.type,
        message: err.message,
        category: 'validation',
        retryable: false
      }
    case ErrorType.NotFound:
      return {
        kind: 'not_found',
        resource: options.resource ?? 'resource',
        message: err.message,
        category: 'not_found',
        retryable: false
      }
    case ErrorType.RateLimit:
      return {
        kind: 'retryable',
        code: ErrorType.RateLimit,
        retryAfterMs: (err.details?.retryAfterMs as number | undefined) ?? undefined,
        message: err.message,
        category: 'rate_limit',
        retryable: true
      }
    case ErrorType.Network:
      return { kind: 'retryable', code: err.type, message: err.message, category: 'network', retryable: true }
    case ErrorType.Server:
      return { kind: 'retryable', code: err.type, message: err.message, category: 'server', retryable: true }
    case ErrorType.Permission:
      return {
        kind: 'auth',
        code: err.type,
        recoverable: false,
        message: err.message,
        category: 'auth',
        retryable: false
      }
    default:
      return {
        kind: 'fatal',
        code: err.type,
        message: err.message,
        correlationId: newCorrelationId(),
        category: 'unknown',
        retryable: false
      }
  }
}

export function isRetryable(err: AppError): err is AppErrorRetryable {
  return err.kind === 'retryable'
}

export function isAuthError(err: AppError): err is AppErrorAuth {
  return err.kind === 'auth'
}
