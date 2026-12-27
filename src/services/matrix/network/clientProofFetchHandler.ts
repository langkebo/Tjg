/**
 * 客户端 Proof 响应处理与统一请求 URL 解析。
 *
 * 由 `runtimeFetch.ts` 组合进 fetch 链路；依赖 `clientAuthProof` 的 mode / 审计计数。
 */
import { toAppError } from '@/common/errors'
import {
  getClientProofMode,
  recordClientProofBlocked,
  recordClientProofReplayRetried
} from '@/services/matrix/network/clientAuthProof'
import {
  extractAccessToken,
  notifyClientProofRejected,
  notifyClientProofSessionInvalid
} from '@/services/matrix/network/sessionInvalidNotifier'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('RuntimeFetch')

/** 从 fetch 入参解析出 URL 字符串（string / URL / Request 统一处理）。 */
export function resolveRequestUrl(input: URL | RequestInfo): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
}

const CLIENT_PROOF_RETRY_ERRCODES = new Set(['M_CLIENT_PROOF_REQUIRED', 'M_CLIENT_PROOF_REPLAY'])
const CLIENT_PROOF_SESSION_ERRCODES = new Set(['M_CLIENT_REVOKED', 'M_CLIENT_BINDING_MISMATCH'])
const CLIENT_PROOF_REJECT_ERRCODES = new Set(['M_CLIENT_FORBIDDEN', 'M_CLIENT_ATTESTATION_REQUIRED'])

/** 读取 Matrix 错误响应中的 errcode；只在 401/403 且启用 Proof 时克隆解析。 */
async function readMatrixErrcode(response: Response): Promise<string | null> {
  const status = (response as { status?: unknown }).status
  if (status !== 401 && status !== 403) return null
  try {
    if (typeof response.clone !== 'function') return null
    const payload = (await response.clone().json()) as { errcode?: unknown } | null
    return typeof payload?.errcode === 'string' ? payload.errcode : null
  } catch {
    return null
  }
}

function handleClientProofFailure(errcode: string, url: string, accessToken: string | null): void {
  if (CLIENT_PROOF_SESSION_ERRCODES.has(errcode)) {
    // 登录/注册/改密入口的设备不匹配是业务结论，不触发统一登出
    if (/\/(login|register|account\/password)(\/|\?|$)/.test(url)) return
    notifyClientProofSessionInvalid(errcode, accessToken)
    return
  }
  if (CLIENT_PROOF_REJECT_ERRCODES.has(errcode)) {
    // 契约 §9：提示升级客户端或说明当前环境不受支持，不得绕过
    notifyClientProofRejected(errcode, url)
  }
}

function createClientProofRetryExhaustedError(errcode: string, status: number): Error {
  const error = new Error(errcode)
  Object.assign(error, { errcode, httpStatus: status })
  return error
}

/**
 * 客户端 Proof 响应处理（仅 `VITE_CLIENT_PROOF_MODE != off` 时生效）：
 * - `M_CLIENT_PROOF_REQUIRED` / `M_CLIENT_PROOF_REPLAY`：重新签名（新 nonce/ts）后重试一次；
 *   enforce 下重试仍为 Proof 类错误（`CLIENT_PROOF_RETRY_ERRCODES` / `CLIENT_PROOF_REJECT_ERRCODES`）
 *   才抛出映射后的 {@link AppError} 并计 `blocked`，其它错误码（如 `M_UNKNOWN_TOKEN`、
 *   `M_LIMIT_EXCEEDED`）直接返回重试响应，交由 SDK 与限流/会话处理链；
 * - `enforce` 下 `M_CLIENT_REVOKED` / `M_CLIENT_BINDING_MISMATCH`：触发统一登出；
 * - `M_CLIENT_FORBIDDEN` / `M_CLIENT_ATTESTATION_REQUIRED`：广播提示事件（UI 展示明确的升级/环境不受支持提示）。
 */
export function wrapWithClientProofHandling(fetchFn: typeof globalThis.fetch): typeof globalThis.fetch {
  return (async (input: URL | RequestInfo, init?: RequestInit) => {
    const mode = getClientProofMode()
    if (mode === 'off') return fetchFn(input, init)
    const url = resolveRequestUrl(input)
    const response = await fetchFn(input, init)
    const errcode = await readMatrixErrcode(response)
    if (!errcode) return response
    const accessToken = extractAccessToken(url, input, init)
    if (CLIENT_PROOF_RETRY_ERRCODES.has(errcode)) {
      recordClientProofReplayRetried()
      logger.warn(`客户端 Proof 校验未通过（${errcode}），重新签名后重试一次: ${url}`)
      const retried = await fetchFn(input, init)
      const retryErrcode = await readMatrixErrcode(retried)
      if (retryErrcode && mode === 'enforce') {
        handleClientProofFailure(retryErrcode, url, accessToken)
        if (CLIENT_PROOF_RETRY_ERRCODES.has(retryErrcode) || CLIENT_PROOF_REJECT_ERRCODES.has(retryErrcode)) {
          recordClientProofBlocked()
          throw toAppError(createClientProofRetryExhaustedError(retryErrcode, retried.status))
        }
      }
      return retried
    }
    if (mode === 'enforce') handleClientProofFailure(errcode, url, accessToken)
    return response
  }) as typeof globalThis.fetch
}
