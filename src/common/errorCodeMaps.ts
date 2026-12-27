/**
 * Matrix / synapse-rust 错误码单一映射表（single source of truth）。
 *
 * `toAppError` 只查本表；`tests/fixtures/backend-matrix-errors.json` 是后端错误码契约快照
 * （synapse-common/src/error/code.rs），由 `src/common/__tests__/error-mapping.contract.test.ts`
 * 逐码比对，禁止再维护第二份映射。
 *
 * `M_UNKNOWN` 不走本表：后端把 400/409/500/501/503 都映射到该码，必须结合 HTTP 状态消歧，
 * 见 `matrixUnknownSemantics.ts` 与 `errors.ts` 的 5xx 兜底。
 */

export type ErrorCategory =
  | 'auth'
  | 'client_proof'
  | 'origin'
  | 'installation'
  | 'validation'
  | 'not_found'
  | 'rate_limit'
  | 'server'
  | 'network'
  | 'unknown'

export type AppErrorKind = 'auth' | 'validation' | 'not_found' | 'retryable' | 'fatal'

export interface MatrixErrorRule {
  errcode: string
  /** 后端契约约定的 HTTP 状态码（仅作契约与文档用途，运行时仍以响应实际状态为准）。 */
  httpStatus: number
  /** 前端错误分类（含 origin / installation / client_proof 等语义分组）。 */
  category: ErrorCategory
  /** 对应 `AppError.kind` 分支。 */
  kind: AppErrorKind
  /** 仅 auth 分支有意义：UI 是否引导重新登录。 */
  recoverable?: boolean
  retryable: boolean
  i18nKey: string
}

/**
 * i18n key 字面量注册表（键注册表位置）。
 *
 * 翻译键集中声明为对象字面量属性值，供 `pnpm check:i18n-dead-keys` 识别引用；
 * 规则表统一通过 `ERROR_I18N_KEYS.*` 引用，避免把键直接作为辅助函数实参而被误判为孤儿 key。
 */
const ERROR_I18N_KEYS = {
  DEFAULT_BAD_REQUEST: 'error.matrix.bad_request',
  DEFAULT_NOT_FOUND: 'error.matrix.not_found',
  M_FORBIDDEN: 'error.matrix.forbidden',
  M_UNKNOWN_TOKEN: 'error.matrix.unknown_token',
  M_MISSING_TOKEN: 'error.matrix.missing_token',
  M_LIMIT_EXCEEDED: 'error.matrix.rate_limited',
  M_USER_DEACTIVATED: 'error.matrix.user_deactivated',
  M_USER_IN_USE: 'error.matrix.user_in_use',
  M_INVALID_USERNAME: 'error.matrix.invalid_username',
  M_ROOM_IN_USE: 'error.matrix.room_in_use',
  M_INVALID_ROOM_STATE: 'error.matrix.invalid_room_state',
  M_THREEPID_IN_USE: 'error.matrix.threepid_in_use',
  M_THREEPID_NOT_FOUND: 'error.matrix.threepid_not_found',
  M_SERVER_NOT_TRUSTED: 'error.matrix.server_unavailable',
  M_UNSUPPORTED_ROOM_VERSION: 'error.matrix.unsupported_room_version',
  M_INCOMPATIBLE_ROOM_VERSION: 'error.matrix.incompatible_room_version',
  M_GUEST_ACCESS_FORBIDDEN: 'error.matrix.guest_forbidden',
  M_EXCLUSIVE: 'error.matrix.exclusive',
  M_REQUEST_TIMEOUT: 'error.matrix.timeout',
  M_ADMIN_MFA_REQUIRED: 'error.matrix.uia_required',
  M_CLIENT_PROOF_REQUIRED: 'error.matrix.client_proof_required',
  M_CLIENT_PROOF_REPLAY: 'error.matrix.client_proof_replay',
  M_CLIENT_FORBIDDEN: 'error.matrix.client_forbidden',
  M_CLIENT_REVOKED: 'error.matrix.client_revoked',
  M_CLIENT_ATTESTATION_REQUIRED: 'error.matrix.client_attestation_required',
  M_CLIENT_ATTESTATION_UNAVAILABLE: 'error.matrix.client_attestation_unavailable',
  M_CLIENT_BINDING_MISMATCH: 'error.matrix.client_binding_mismatch',
  M_WEAK_PASSWORD: 'error.matrix.weak_password',
  FRIEND_ALREADY_EXISTS: 'error.matrix.friend_exists',
  FRIEND_REQUEST_PENDING: 'error.matrix.friend_pending'
} as const

const authRule = (errcode: string, httpStatus: number, i18nKey: string, recoverable = false): MatrixErrorRule => ({
  errcode,
  httpStatus,
  category: 'auth',
  kind: 'auth',
  recoverable,
  retryable: false,
  i18nKey
})

const validationRule = (
  errcode: string,
  httpStatus: number,
  i18nKey: string = ERROR_I18N_KEYS.DEFAULT_BAD_REQUEST
): MatrixErrorRule => ({
  errcode,
  httpStatus,
  category: 'validation',
  kind: 'validation',
  retryable: false,
  i18nKey
})

const notFoundRule = (
  errcode: string,
  httpStatus: number,
  i18nKey: string = ERROR_I18N_KEYS.DEFAULT_NOT_FOUND
): MatrixErrorRule => ({
  errcode,
  httpStatus,
  category: 'not_found',
  kind: 'not_found',
  retryable: false,
  i18nKey
})

const retryableRule = (
  errcode: string,
  httpStatus: number,
  category: ErrorCategory,
  i18nKey: string
): MatrixErrorRule => ({
  errcode,
  httpStatus,
  category,
  kind: 'retryable',
  retryable: true,
  i18nKey
})

/** 与 synapse-rust `MatrixErrorCode` 一一对应的后端契约映射（顺序与 code.rs 一致）。 */
const BACKEND_ERROR_RULES: readonly MatrixErrorRule[] = [
  authRule('M_FORBIDDEN', 403, ERROR_I18N_KEYS.M_FORBIDDEN),
  authRule('M_UNKNOWN_TOKEN', 401, ERROR_I18N_KEYS.M_UNKNOWN_TOKEN, true),
  authRule('M_MISSING_TOKEN', 401, ERROR_I18N_KEYS.M_MISSING_TOKEN, true),
  validationRule('M_BAD_JSON', 400),
  validationRule('M_NOT_JSON', 400),
  notFoundRule('M_NOT_FOUND', 404),
  retryableRule('M_LIMIT_EXCEEDED', 429, 'rate_limit', ERROR_I18N_KEYS.M_LIMIT_EXCEEDED),
  // M_UNKNOWN 由 matrixUnknownSemantics + 5xx 兜底处理，不在表内
  notFoundRule('M_UNRECOGNIZED', 404),
  // 非规范码，语义等同「凭证无效/缺失」⇒ 复用 unknown_token 的「会话已过期，请重新登录」
  authRule('M_UNAUTHORIZED', 401, ERROR_I18N_KEYS.M_UNKNOWN_TOKEN, true),
  authRule('M_USER_DEACTIVATED', 403, ERROR_I18N_KEYS.M_USER_DEACTIVATED),
  validationRule('M_USER_IN_USE', 400, ERROR_I18N_KEYS.M_USER_IN_USE),
  validationRule('M_INVALID_USERNAME', 400, ERROR_I18N_KEYS.M_INVALID_USERNAME),
  validationRule('M_APPSERVICE_LOGIN_UNSUPPORTED', 400),
  validationRule('M_ROOM_IN_USE', 409, ERROR_I18N_KEYS.M_ROOM_IN_USE),
  validationRule('M_INVALID_ROOM_STATE', 400, ERROR_I18N_KEYS.M_INVALID_ROOM_STATE),
  validationRule('M_THREEPID_IN_USE', 409, ERROR_I18N_KEYS.M_THREEPID_IN_USE),
  notFoundRule('M_THREEPID_NOT_FOUND', 400, ERROR_I18N_KEYS.M_THREEPID_NOT_FOUND),
  authRule('M_THREEPID_AUTH_FAILED', 403, ERROR_I18N_KEYS.M_FORBIDDEN),
  authRule('M_THREEPID_DENIED', 403, ERROR_I18N_KEYS.M_FORBIDDEN),
  retryableRule('M_SERVER_NOT_TRUSTED', 502, 'server', ERROR_I18N_KEYS.M_SERVER_NOT_TRUSTED),
  validationRule('M_UNSUPPORTED_ROOM_VERSION', 400, ERROR_I18N_KEYS.M_UNSUPPORTED_ROOM_VERSION),
  validationRule('M_INCOMPATIBLE_ROOM_VERSION', 400, ERROR_I18N_KEYS.M_INCOMPATIBLE_ROOM_VERSION),
  validationRule('M_BAD_STATE', 400),
  authRule('M_GUEST_ACCESS_FORBIDDEN', 403, ERROR_I18N_KEYS.M_GUEST_ACCESS_FORBIDDEN),
  validationRule('M_CAPTCHA_NEEDED', 400),
  validationRule('M_CAPTCHA_INVALID', 400),
  validationRule('M_MISSING_PARAM', 400),
  validationRule('M_INVALID_PARAM', 400),
  validationRule('M_TOO_LARGE', 413),
  validationRule('M_EXCLUSIVE', 409, ERROR_I18N_KEYS.M_EXCLUSIVE),
  authRule('M_RESOURCE_LIMIT_EXCEEDED', 403, ERROR_I18N_KEYS.M_FORBIDDEN),
  authRule('M_CANNOT_LEAVE_SERVER_NOTICE_ROOM', 403, ERROR_I18N_KEYS.M_FORBIDDEN),
  retryableRule('M_REQUEST_TIMEOUT', 504, 'server', ERROR_I18N_KEYS.M_REQUEST_TIMEOUT),
  retryableRule('M_USER_LIMIT_EXCEEDED', 429, 'rate_limit', ERROR_I18N_KEYS.M_LIMIT_EXCEEDED),
  validationRule('M_UNKNOWN_POS', 400),
  validationRule('M_BAD_PAGINATION', 400),
  retryableRule('M_CONTENT_SCAN_FAILED', 502, 'server', ERROR_I18N_KEYS.M_SERVER_NOT_TRUSTED),
  retryableRule('M_CONTENT_SCAN_DISABLED', 501, 'server', ERROR_I18N_KEYS.M_SERVER_NOT_TRUSTED),
  validationRule('M_KEY_TOO_LARGE', 400),
  validationRule('M_PROFILE_TOO_LARGE', 400),
  notFoundRule('M_UNKNOWN_DEVICE', 404),
  authRule('M_FEDPROXY_DESTINATION_DENIED', 403, ERROR_I18N_KEYS.M_FORBIDDEN),
  authRule('M_FEDPROXY_PATH_NOT_ALLOWED', 403, ERROR_I18N_KEYS.M_FORBIDDEN),
  retryableRule('M_FEDPROXY_CONNECTION_FAILED', 502, 'server', ERROR_I18N_KEYS.M_SERVER_NOT_TRUSTED),
  authRule('M_ADMIN_MFA_REQUIRED', 403, ERROR_I18N_KEYS.M_ADMIN_MFA_REQUIRED),
  retryableRule('M_CLIENT_PROOF_REQUIRED', 401, 'client_proof', ERROR_I18N_KEYS.M_CLIENT_PROOF_REQUIRED),
  retryableRule('M_CLIENT_PROOF_REPLAY', 403, 'client_proof', ERROR_I18N_KEYS.M_CLIENT_PROOF_REPLAY),
  {
    errcode: 'M_CLIENT_FORBIDDEN',
    httpStatus: 403,
    category: 'origin',
    kind: 'auth',
    recoverable: false,
    retryable: false,
    i18nKey: ERROR_I18N_KEYS.M_CLIENT_FORBIDDEN
  },
  {
    errcode: 'M_CLIENT_REVOKED',
    httpStatus: 403,
    category: 'installation',
    kind: 'auth',
    recoverable: true,
    retryable: false,
    i18nKey: ERROR_I18N_KEYS.M_CLIENT_REVOKED
  },
  {
    errcode: 'M_CLIENT_ATTESTATION_REQUIRED',
    httpStatus: 403,
    category: 'installation',
    kind: 'auth',
    recoverable: false,
    retryable: false,
    i18nKey: ERROR_I18N_KEYS.M_CLIENT_ATTESTATION_REQUIRED
  },
  retryableRule(
    'M_CLIENT_ATTESTATION_UNAVAILABLE',
    503,
    'client_proof',
    ERROR_I18N_KEYS.M_CLIENT_ATTESTATION_UNAVAILABLE
  ),
  {
    errcode: 'M_CLIENT_BINDING_MISMATCH',
    httpStatus: 403,
    category: 'installation',
    kind: 'auth',
    recoverable: true,
    retryable: false,
    i18nKey: ERROR_I18N_KEYS.M_CLIENT_BINDING_MISMATCH
  }
]

/**
 * 历史别名：synapse-rust `code.rs` 不再返回（或从未返回）的错误码，
 * 保留映射避免旧服务端/既有测试回归；不列入后端契约 fixture。
 */
const LEGACY_ALIAS_RULES: readonly MatrixErrorRule[] = [
  // synapse-rust 当前把无效 Proof 归并到 M_CLIENT_PROOF_REQUIRED
  retryableRule('M_CLIENT_PROOF_INVALID', 401, 'client_proof', ERROR_I18N_KEYS.M_CLIENT_PROOF_REQUIRED),
  validationRule('M_INVALID_EMAIL', 400),
  validationRule('M_WEAK_PASSWORD', 400, ERROR_I18N_KEYS.M_WEAK_PASSWORD),
  validationRule('FRIEND_ALREADY_EXISTS', 409, ERROR_I18N_KEYS.FRIEND_ALREADY_EXISTS),
  validationRule('FRIEND_REQUEST_PENDING', 409, ERROR_I18N_KEYS.FRIEND_REQUEST_PENDING)
]

export const MATRIX_ERROR_RULES: readonly MatrixErrorRule[] = [...BACKEND_ERROR_RULES, ...LEGACY_ALIAS_RULES]

const RULES_BY_ERRCODE: ReadonlyMap<string, MatrixErrorRule> = new Map(
  MATRIX_ERROR_RULES.map((rule) => [rule.errcode, rule])
)

export function lookupMatrixErrorRule(errcode: string | undefined): MatrixErrorRule | undefined {
  return errcode ? RULES_BY_ERRCODE.get(errcode) : undefined
}

/**
 * 兼容既有调用方：由单一映射表派生的 errcode → i18n key 视图。
 * 使用 `Map` 而非普通对象：服务端可控 errcode 索引普通对象会命中原型链
 * （如 `constructor` / `toString`），产出非字符串的 i18nKey。
 */
export const I18N_KEY_MAP: ReadonlyMap<string, string> = new Map(
  MATRIX_ERROR_RULES.map((rule) => [rule.errcode, rule.i18nKey])
)

export const AUTH_ERRCODES: ReadonlySet<string> = new Set(
  MATRIX_ERROR_RULES.filter((rule) => rule.kind === 'auth').map((rule) => rule.errcode)
)

export const VALIDATION_ERRCODES: ReadonlySet<string> = new Set(
  MATRIX_ERROR_RULES.filter((rule) => rule.kind === 'validation').map((rule) => rule.errcode)
)

/**
 * K-38：阅后即焚准入失败的原因码 → 对应 i18n key。
 *
 * 服务端按「成员数 → 唯一 peer → 私密标记 → 互为好友 → 已加密」顺序返回 403
 * 与具体原因码；保留旧的 `burn_after_read_requires_direct_room` 兼容旧服务端。
 * 仅按结构化 `error` / `errcode` 字段精确匹配，不再做 message 子串匹配。
 * 使用 `Map` 避免服务端可控原因码命中原型链（`constructor` / `toString` 等）。
 */
export const BURN_AFTER_READ_REASON_I18N_KEYS: ReadonlyMap<string, string> = new Map([
  ['burn_after_read_requires_two_members', 'error.matrix.burn_requires_two_members'],
  ['burn_after_read_requires_unique_peer', 'error.matrix.burn_requires_unique_peer'],
  ['burn_after_read_requires_private_room', 'error.matrix.burn_requires_private_room'],
  ['burn_after_read_requires_mutual_friend', 'error.matrix.burn_requires_mutual_friend'],
  ['burn_after_read_requires_encryption', 'error.matrix.burn_requires_encryption'],
  ['burn_after_read_requires_direct_room', 'error.matrix.burn_requires_direct_room']
])
