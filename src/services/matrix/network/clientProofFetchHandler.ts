/**
 * 客户端 Proof 响应处理与统一请求 URL 解析。
 *
 * 由 `runtimeFetch.ts` 组合进 fetch 链路；依赖 `clientAuthProof` 的 mode / 审计计数。
 */
import { toAppError } from '@/common/errors'
import { getMatrixAccessToken } from '@/services/matrix/matrixClientAccessor'
import {
  calibrateClientClockFromResponse,
  getClientProofMode,
  recordClientProofBlocked,
  recordClientProofReplayRetried,
  resetClientDeviceIdentity
} from '@/services/matrix/network/clientAuthProof'
import { createReplayableRequestPlan } from '@/services/matrix/network/requestReplay'
import {
  extractAccessToken,
  notifyClientProofRejected,
  notifyClientProofSessionInvalid
} from '@/services/matrix/network/sessionInvalidNotifier'
import { sleep } from '@/utils/backoff'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('RuntimeFetch')

/** 从 fetch 入参解析出 URL 字符串（string / URL / Request 统一处理）。 */
export function resolveRequestUrl(input: URL | RequestInfo): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
}

const CLIENT_PROOF_RETRY_ERRCODES = new Set(['M_CLIENT_PROOF_REQUIRED', 'M_CLIENT_PROOF_REPLAY'])
const CLIENT_PROOF_SESSION_ERRCODES = new Set(['M_CLIENT_REVOKED', 'M_CLIENT_BINDING_MISMATCH'])
const CLIENT_PROOF_REJECT_ERRCODES = new Set(['M_CLIENT_FORBIDDEN', 'M_CLIENT_ATTESTATION_REQUIRED'])
const CLIENT_ATTESTATION_UNAVAILABLE_ERRCODE = 'M_CLIENT_ATTESTATION_UNAVAILABLE'
/** 应用证明验证服务临时不可用（503）时的退避重试次数与基准间隔。 */
const CLIENT_ATTESTATION_UNAVAILABLE_MAX_RETRIES = 2
const CLIENT_ATTESTATION_UNAVAILABLE_BASE_DELAY_MS = 300

/** 读取 Matrix 错误响应中的 errcode；只在 401/403/503 且启用 Proof 时克隆解析。 */
async function readMatrixErrcode(response: Response): Promise<string | null> {
  const status = (response as { status?: unknown }).status
  if (status !== 401 && status !== 403 && status !== 503) return null
  try {
    if (typeof response.clone !== 'function') return null
    const payload = (await response.clone().json()) as { errcode?: unknown } | null
    return typeof payload?.errcode === 'string' ? payload.errcode : null
  } catch {
    return null
  }
}

async function handleClientProofFailure(errcode: string, url: string, accessToken: string | null): Promise<void> {
  if (CLIENT_PROOF_SESSION_ERRCODES.has(errcode)) {
    // 登录/注册/改密入口的设备不匹配是业务结论，不触发统一登出；
    // 但 M_CLIENT_REVOKED 说明本机密钥已被服务端吊销，必须等待身份重置完成再返回错误，
    // 否则用户立即重试仍会携带旧 key_id 被服务端持续拒绝。
    if (/\/(login|register|account\/password)(\/|\?|$)/.test(url)) {
      if (errcode === 'M_CLIENT_REVOKED') {
        try {
          await resetClientDeviceIdentity()
        } catch (error) {
          logger.warn(`撤销后重置设备身份失败: ${String(error)}`)
        }
      }
      return
    }
    // 旧 access token 的在途请求（如刷新轮换后迟到返回）不应触发当前会话登出
    const currentToken = getMatrixAccessToken()
    if (accessToken && currentToken && currentToken !== accessToken) {
      logger.warn(`忽略旧 access token 的 ${errcode} 会话失效处理: ${url}`)
      return
    }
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
 * - `M_CLIENT_ATTESTATION_UNAVAILABLE`：应用证明验证服务临时不可用（503），按指数退避重试
 *   （不提示升级客户端）；重试仍不可用时原样返回响应，交给上层按 5xx 可重试处理；
 * - `M_CLIENT_PROOF_REQUIRED` / `M_CLIENT_PROOF_REPLAY`：重新签名（新 nonce/ts）后重试一次；
 *   enforce 下重试仍为 Proof 类错误（`CLIENT_PROOF_RETRY_ERRCODES` / `CLIENT_PROOF_REJECT_ERRCODES`）
 *   才抛出映射后的 {@link AppError} 并计 `blocked`，其它错误码（如 `M_UNKNOWN_TOKEN`、
 *   `M_LIMIT_EXCEEDED`）直接返回重试响应，交由 SDK 与限流/会话处理链；
 * - `M_CLIENT_REVOKED` / `M_CLIENT_BINDING_MISMATCH`：audit/enforce 均触发统一登出，
 *   登录/注册入口的 `M_CLIENT_REVOKED` 等待重置设备身份后返回错误；
 * - `M_CLIENT_FORBIDDEN` / `M_CLIENT_ATTESTATION_REQUIRED`（enforce）：广播提示事件
 *   （UI 展示明确的升级/环境不受支持提示）。
 */
export function wrapWithClientProofHandling(fetchFn: typeof globalThis.fetch): typeof globalThis.fetch {
  return (async (input: URL | RequestInfo, init?: RequestInit) => {
    const mode = getClientProofMode()
    if (mode === 'off') return fetchFn(input, init)
    const url = resolveRequestUrl(input)
    const plan = await createReplayableRequestPlan(input, init)
    const send = () => (plan.normalized ? fetchFn(plan.url, plan.buildInit()) : fetchFn(input, init))
    let response = await send()
    let errcode = await readMatrixErrcode(response)
    if (errcode === CLIENT_ATTESTATION_UNAVAILABLE_ERRCODE) {
      for (let attempt = 0; attempt < CLIENT_ATTESTATION_UNAVAILABLE_MAX_RETRIES && plan.replayable; attempt += 1) {
        const delay = CLIENT_ATTESTATION_UNAVAILABLE_BASE_DELAY_MS * 2 ** attempt
        logger.warn(`应用证明验证服务暂不可用（${errcode}），${delay}ms 后第 ${attempt + 1} 次重试: ${url}`)
        await sleep(delay)
        response = await send()
        errcode = await readMatrixErrcode(response)
        if (errcode !== CLIENT_ATTESTATION_UNAVAILABLE_ERRCODE) break
      }
      if (errcode === CLIENT_ATTESTATION_UNAVAILABLE_ERRCODE) {
        return response
      }
    }
    if (!errcode) return response
    const accessToken = extractAccessToken(input, init)
    if (CLIENT_PROOF_RETRY_ERRCODES.has(errcode)) {
      recordClientProofReplayRetried()
      if (!plan.replayable) {
        logger.warn(`客户端 Proof 校验未通过（${errcode}），但请求 body 不可重放，无法重试: ${url}`)
        if (mode === 'enforce') {
          recordClientProofBlocked()
          throw toAppError(createClientProofRetryExhaustedError(errcode, response.status))
        }
        return response
      }
      if (calibrateClientClockFromResponse(response)) {
        logger.warn(`检测到设备时间偏移，已按服务端 Date 校准后重试: ${url}`)
      }
      logger.warn(`客户端 Proof 校验未通过（${errcode}），重新签名后重试一次: ${url}`)
      const retried = await send()
      const retryErrcode = await readMatrixErrcode(retried)
      if (retryErrcode) {
        if (CLIENT_PROOF_SESSION_ERRCODES.has(retryErrcode) || mode === 'enforce') {
          await handleClientProofFailure(retryErrcode, url, accessToken)
        }
        if (
          mode === 'enforce' &&
          (CLIENT_PROOF_RETRY_ERRCODES.has(retryErrcode) || CLIENT_PROOF_REJECT_ERRCODES.has(retryErrcode))
        ) {
          recordClientProofBlocked()
          throw toAppError(createClientProofRetryExhaustedError(retryErrcode, retried.status))
        }
      }
      return retried
    }
    if (CLIENT_PROOF_SESSION_ERRCODES.has(errcode) || mode === 'enforce') {
      await handleClientProofFailure(errcode, url, accessToken)
    }
    return response
  }) as typeof globalThis.fetch
}
