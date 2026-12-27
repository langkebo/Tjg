/**
 * Matrix / 传输 / AppException 错误语义分类规则表与 `toAppError` 主分支。
 *
 * 由 `errors.ts` re-export，调用方仍从 `@/common/errors` 导入 `toAppError`。
 * 规则数据（errcode → 分类与文案 key）来自 `errorCodeMaps.ts`，这里只做分支决策。
 */

import { I18N_KEY_MAP, lookupMatrixErrorRule } from './errorCodeMaps'
import {
  type AnyErrorLike,
  extractErrorErrcode,
  extractErrorHttpStatus,
  extractRetryAfterMs,
  newCorrelationId,
  resolveBurnAfterReadErrorI18nKey
} from './errorInspection'
import type { AppError, ToAppErrorOptions } from './errors'
import { AppException, ErrorType } from './exception'
import { notImplementedError, resolveUnknownErrcodeSemantics } from './matrixUnknownSemantics'
import { mapSdkTypedError } from './sdkErrorMapping'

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
