import { useMitt } from '@/composables/common/useMitt'
import { MittEnum } from '@/enums/chat'
import { MATRIX_ROOT } from '@/services/matrix/paths/prefixes'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('RuntimeFetch')

/** 401 会话失效广播的最小间隔：一次 401 风暴（多端点同时失败）只登出一次。 */
const SESSION_INVALID_NOTIFY_COOLDOWN_MS = 30_000
let sessionInvalidNotifiedAt = 0
/** 客户端 Proof 会话失效独立冷却，避免被普通 401 广播抢占而吞掉吊销原因。 */
let clientProofSessionNotifiedAt = 0
let clientProofSessionLastErrcode = ''
/** 401 响应体探测去重：同一时刻仅允许一个探测在途。 */
let unknownTokenProbeInFlight = false

/** 客户端接入拒绝提示的最小间隔：sync 等轮询场景避免重复弹提示。 */
const CLIENT_PROOF_REJECT_COOLDOWN_MS = 30_000
let clientProofRejectedNotifiedAt = 0

/** 读取 HeadersInit（Headers / 数组 / 普通对象）中的指定头。 */
function readHeaderValue(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null
  const target = name.toLowerCase()
  if (headers instanceof Headers) return headers.get(name)
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (String(key).toLowerCase() === target) return String(value)
    }
    return null
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value ?? null
  }
  return null
}

/**
 * 从请求中提取 access token，随会话失效事件一起广播。
 *
 * 切换账号时旧会话的在途请求可能晚于新登录返回 401；只凭 URL 无法区分，
 * home 窗口需要用它和当前 token 比对，避免旧 token 的 401 把新会话登出。
 */
export function extractAccessToken(input: URL | RequestInfo, init?: RequestInit): string | null {
  const authorization =
    readHeaderValue(init?.headers, 'authorization') ??
    (typeof Request !== 'undefined' && input instanceof Request
      ? readHeaderValue(input.headers, 'authorization')
      : null)
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match) return match[1].trim() || null
  }
  return null
}

/**
 * `401 M_UNKNOWN_TOKEN` 表示服务端已吊销 access token（改密、被踢下线、token 重置等）。
 *
 * 重启应用时若 sync 未启动或未收到 WS 的 `TOKEN_EXPIRED`，应用会永久停留在 401 故障态
 * （报告 P-01）。因此在 HTTP 边界兜底：命中即广播 `SESSION_AUTH_INVALID`，由 home 窗口
 * 统一清理会话并打开登录窗口。
 *
 * 广播携带发起请求的 access token，供接收方区分「当前会话失效」与「旧会话残留 401」。
 */
export function notifySessionInvalid(url: string, response: Response, accessToken: string | null = null): void {
  if (response.status !== 401) return
  if (!url.includes(`${MATRIX_ROOT}/`)) return
  // 登录/注册/访客探测的 401 是业务结论，不是会话失效
  if (/\/(login|register|account\/guest)(\/|\?|$)/.test(url)) return
  if (Date.now() - sessionInvalidNotifiedAt < SESSION_INVALID_NOTIFY_COOLDOWN_MS) return
  if (unknownTokenProbeInFlight) return

  let cloned: Response
  try {
    cloned = response.clone()
  } catch {
    // 响应不可克隆（测试桩 / body 已消费）时跳过探测，不能影响正常返回
    return
  }

  unknownTokenProbeInFlight = true
  void cloned
    .json()
    .then((payload: unknown) => {
      const errcode = (payload as { errcode?: unknown } | null)?.errcode
      if (errcode !== 'M_UNKNOWN_TOKEN') return
      if (Date.now() - sessionInvalidNotifiedAt < SESSION_INVALID_NOTIFY_COOLDOWN_MS) return
      sessionInvalidNotifiedAt = Date.now()
      logger.warn('access token 已失效（401 M_UNKNOWN_TOKEN），触发统一登出回到登录页')
      useMitt.emit(MittEnum.SESSION_AUTH_INVALID, { accessToken })
    })
    .catch(() => {
      // 响应体不是 JSON（代理/网关错误页）时无需处理
    })
    .finally(() => {
      unknownTokenProbeInFlight = false
    })
}

/**
 * `app_only` 下服务端返回 `M_CLIENT_REVOKED` / `M_CLIENT_BINDING_MISMATCH`：
 * 设备已被吊销或 Token 与设备不匹配，本地会话无法继续使用，与 401 共用统一登出流程。
 *
 * 使用独立冷却并按 errcode 去重：普通 401 或不同类型的客户端失效事件不得吞掉吊销原因，
 * 否则主窗口无法进入设备身份重置分支。
 */
export function notifyClientProofSessionInvalid(errcode: string, accessToken: string | null = null): void {
  const now = Date.now()
  if (
    clientProofSessionLastErrcode === errcode &&
    now - clientProofSessionNotifiedAt < SESSION_INVALID_NOTIFY_COOLDOWN_MS
  ) {
    return
  }
  clientProofSessionNotifiedAt = now
  clientProofSessionLastErrcode = errcode
  logger.warn(`客户端 Proof 会话失效（${errcode}），触发统一登出回到登录页`)
  useMitt.emit(MittEnum.SESSION_AUTH_INVALID, { accessToken, reason: errcode })
}

/**
 * `M_CLIENT_FORBIDDEN` / `M_CLIENT_ATTESTATION_REQUIRED`：客户端来源不受支持或缺少应用证明。
 *
 * 契约 §9 要求提示用户升级客户端或说明当前环境不受支持，不得绕过；广播给 UI 展示明确提示，
 * 而不是只依赖调用方展示通用错误。
 */
export function notifyClientProofRejected(errcode: string, url: string): void {
  if (Date.now() - clientProofRejectedNotifiedAt < CLIENT_PROOF_REJECT_COOLDOWN_MS) return
  clientProofRejectedNotifiedAt = Date.now()
  logger.warn(`客户端接入被拒绝（${errcode}），提示用户升级客户端或检查环境: ${url}`)
  useMitt.emit(MittEnum.CLIENT_PROOF_REJECTED, { errcode, url })
}

/** 测试用：重置会话失效/客户端拒绝广播的冷却时间。 */
export function __resetSessionInvalidNotifierForTests(): void {
  sessionInvalidNotifiedAt = 0
  clientProofSessionNotifiedAt = 0
  clientProofSessionLastErrcode = ''
  unknownTokenProbeInFlight = false
  clientProofRejectedNotifiedAt = 0
}
