import { hasTauriRuntime } from '@/utils/AppHarness'
import { createLogger } from '@/utils/Logger'
import { WEB_ACCESS_TOKEN_STORAGE_KEY, WEB_SESSION_FALLBACK_STORAGE_KEY } from '@/utils/storageKeys'

const logger = createLogger('MatrixClient')

/**
 * 本地凭证存储边界（TokenStorageBackend）。
 *
 * 安全边界：
 * - 生产构建（`import.meta.env.PROD` 且不在测试运行器）只允许经 Rust IPC 加密链路存取 token；
 *   浏览器 localStorage 回退仅保留在 dev/test / 显式 web-fallback 开关下，且写入路径
 *   fail-closed：生产命中浏览器回退时抛出带 i18n key 的 `TokenStorageUnavailableError`，
 *   绝不静默落盘（该键定义收敛在 `@/utils/storageKeys`）。
 * - JS 层永不接触设备私钥（Olm/Megolm/交叉签名密钥由 Rust crypto store 保管）与房间密钥
 *   导出边界（`exportRoomKeys` 等密钥材料只在 crypto 层流转）；本模块只负责 access/refresh
 *   token 的存储介质选择，不读写任何私钥或密钥导出产物。
 */

/**
 * 是否处于生产构建（TokenStorageBackend 的 fail-closed 判定）。
 *
 * 不能依赖 `import.meta.env.MODE !== 'test'`：`MODE` 由 `vite build --mode <name>` 决定，
 * `vite build --mode test` 会出现 `PROD=true` + `MODE=test`，从而把 fail-closed 关掉。
 * 这里改用测试运行器专有信号 `process.env.VITEST`：只有生产构建且不在测试运行器中才判定
 * 为生产；浏览器/WebView 中 `process` 不存在，生产构建恒按生产处理，构建 mode 无法关闭边界。
 */
function isProductionBuild(): boolean {
  if (!import.meta.env.PROD) return false
  return !(typeof process !== 'undefined' && Boolean(process.env.VITEST))
}

/** 生产构建拒绝浏览器回退存储凭证时携带的 i18n key（zh-CN / en 的 error.json 均有定义）。 */
export const TOKEN_STORAGE_UNAVAILABLE_I18N_KEY = 'error.storage.token_storage_unavailable'

/** 生产构建命中浏览器 localStorage 凭证回退路径时的显式错误（fail-closed，不静默写入）。 */
export class TokenStorageUnavailableError extends Error {
  readonly code = 'TOKEN_STORAGE_UNAVAILABLE'
  readonly i18nKey = TOKEN_STORAGE_UNAVAILABLE_I18N_KEY

  constructor(message = 'Browser credential storage is disabled in production builds; use the Rust IPC secure store') {
    super(message)
    this.name = 'TokenStorageUnavailableError'
  }
}

/**
 * 「强制启用浏览器 at-rest 凭证」开关。
 *
 * 默认语义不变：真机 Tauri 由 Rust 保管凭证，localStorage 不落 token。
 * 但有两种场景 `hasTauriRuntime()` 为真、Rust 存储却实际不可用：
 *  1. 浏览器里的 Tauri shim（e2e `installBrowserTauriShim` 会伪造 `__TAURI_INTERNALS__`）；
 *  2. 宿主 WebView 注入了 shim 但没带真实 Rust 命令。
 * 这两种场景下刷新页面必掉登录（读 IPC 拿不到 token）。显式打开这个开关后，
 * localStorage 作为**回退凭证源**参与读写 —— 代价是 XSS 可窃取 token，
 * 因此默认关闭，只能由开发/测试显式置 1。
 */
export const WEB_SESSION_FALLBACK_KEY = WEB_SESSION_FALLBACK_STORAGE_KEY

/**
 * 当前是否启用「浏览器 at-rest 凭证」读写（仅 dev/test / web-fallback 场景）。
 *
 * 生产构建一律返回 false：Tauri 运行期只走 Rust IPC；非 Tauri 的浏览器回退路径
 * 由写入函数 fail-closed 抛错，读取侧直接返回 null，绝不把 localStorage 里的残留
 * token 当作有效凭证。
 */
export function isWebSessionStoreEnabled(): boolean {
  if (isProductionBuild()) return false
  if (!hasTauriRuntime()) return true
  if (typeof globalThis.localStorage === 'undefined') return false
  try {
    return globalThis.localStorage.getItem(WEB_SESSION_FALLBACK_KEY) === '1'
  } catch {
    return false
  }
}

/** 读取浏览器 at-rest token（生产构建 / Tauri 原生运行期恒为 null，凭证由 Rust 侧保管） */
export function readWebAccessToken(): string | null {
  if (!isWebSessionStoreEnabled()) return null
  if (typeof globalThis.localStorage === 'undefined') return null
  try {
    return globalThis.localStorage.getItem(WEB_ACCESS_TOKEN_STORAGE_KEY)
  } catch {
    return null
  }
}

/**
 * 写入（或清除）浏览器 at-rest token。生产构建 / Tauri 运行期是 no-op —— 凭证只由 Rust 保管。
 *
 * 生产构建命中非 Tauri 的浏览器回退路径时 fail-closed：写入 token 抛出
 * {@link TokenStorageUnavailableError}（带 i18n key），不静默落盘；登出清理（null）
 * 不抛错，并顺手移除历史遗留的 localStorage token（清理不算写入），避免残留凭证。
 *
 * @param token 传 null 表示登出时清除
 */
export function persistWebAccessToken(token: string | null): void {
  if (isProductionBuild()) {
    if (token) {
      if (!hasTauriRuntime()) {
        throw new TokenStorageUnavailableError()
      }
      return
    }
    if (typeof globalThis.localStorage === 'undefined') return
    try {
      globalThis.localStorage.removeItem(WEB_ACCESS_TOKEN_STORAGE_KEY)
    } catch (error) {
      // 清理历史遗留凭证失败不阻塞登出，但留痕便于排查
      logger.warn('Failed to clear legacy web access token:', error)
    }
    return
  }
  // 以下为 dev/test 专用回退路径
  if (!isWebSessionStoreEnabled()) return
  if (typeof globalThis.localStorage === 'undefined') return
  try {
    if (token) {
      globalThis.localStorage.setItem(WEB_ACCESS_TOKEN_STORAGE_KEY, token)
    } else {
      globalThis.localStorage.removeItem(WEB_ACCESS_TOKEN_STORAGE_KEY)
    }
  } catch (error) {
    // 隐私模式/配额满时静默降级，不阻塞登录；但必须留痕，避免又一处「静默失效」
    logger.warn('Failed to persist web access token:', error)
  }
}

/** 持久化刷新后的 token：dev/test 浏览器写 localStorage，其余走 Rust IPC 存储 */
export async function persistRefreshedToken(uid: string, token: string, refreshToken: string): Promise<void> {
  if (isProductionBuild() && !hasTauriRuntime()) {
    throw new TokenStorageUnavailableError()
  }
  // dev/test 浏览器无 Rust 侧存储：写到 localStorage，保证刷新后的 token 也是最新值
  if (isWebSessionStoreEnabled()) {
    persistWebAccessToken(token)
    return
  }
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('update_token', {
    req: {
      uid,
      token,
      refreshToken
    }
  })
}

/** 登出当前过期会话并重置本地状态 */
export async function logoutExpiredSession(): Promise<void> {
  const { sessionOrchestrator } = await import('./auth/SessionOrchestrator')
  await sessionOrchestrator.logoutCurrentSession({ resetLocalState: true, preserveTokens: false })
}

/**
 * 注册系统唤醒（system-resumed）监听器。
 *
 * @returns 取消订阅函数。必须在客户端停止 / 实例切换时调用，否则每次
 * `startClient()` 都会叠加一层监听器，一次系统唤醒会触发 N 次重连。
 */
export function setupSystemResumeListener(onResume: () => void): () => void {
  if (!hasTauriRuntime()) {
    return () => {}
  }

  let disposed = false
  let unlisten: (() => void) | null = null

  import('@tauri-apps/api/event')
    .then(({ listen }) =>
      listen('system-resumed', () => {
        if (disposed) {
          return
        }
        logger.info('[LIFECYCLE] System resumed, reconnecting Matrix sync')
        onResume()
      })
    )
    .then((off) => {
      // 取消订阅可能早于 listen() resolve（异步注册），此时立即注销。
      if (disposed) {
        off()
        return
      }
      unlisten = off
    })
    .catch((err) => {
      logger.warn('Failed to listen for system-resumed event:', err)
    })

  return () => {
    disposed = true
    if (unlisten) {
      unlisten()
      unlisten = null
    }
  }
}
