import { hasTauriRuntime } from '@/utils/AppHarness'
import { createLogger } from '@/utils/Logger'
import { isDesktop } from '@/utils/PlatformConstants'

const logger = createLogger('AppForegroundState')

/**
 * 原生生命周期上报的后台标记。
 *
 * Android WebView 退到后台后 `document.visibilityState` / `document.hasFocus()` 可能仍保持
 * 前台值，不能单独作为「用户正在看当前会话」的依据；原生 `system-backgrounded` /
 * `system-resumed`（见 `src-tauri/src/lib.rs` 移动端 run 循环）才是权威来源。
 */
let nativeBackgrounded = false
let desktopWindowBlurred = false
let initialized = false

/** 当前应用是否处于后台（原生挂起或页面不可见）。 */
export function isAppBackgrounded(): boolean {
  if (nativeBackgrounded) {
    return true
  }
  if (typeof document === 'undefined') {
    return false
  }
  if (document.visibilityState === 'hidden') {
    return true
  }
  // 桌面端最小化/隐藏到托盘后页面可见性可能仍为 visible，但窗口已失去焦点；
  // 此时按后台处理，普通消息才会走系统通知而不是被前台规则吞掉（G-05）。
  if (isDesktop() && desktopWindowBlurred) {
    return true
  }
  if (isDesktop() && typeof document.hasFocus === 'function' && !document.hasFocus()) {
    return true
  }
  return false
}

/** 仅测试用：重置模块状态，避免用例间相互污染。 */
export function resetAppForegroundStateForTest(): void {
  nativeBackgrounded = false
  desktopWindowBlurred = false
  initialized = false
}

/** 应用回到前台或冷启动时清理遗留的系统通知（D-02：旧通知记录残留）。 */
function clearSystemNotifications(): void {
  // 桌面端插件未实现 remove_active 命令，调用会固定产生 "Command remove_active not found" WARN
  if (isDesktop()) {
    return
  }
  import('@tauri-apps/plugin-notification')
    // 注意：cancelAll() 映射到 cancel 命令，要求传入通知 id 列表；清空通知栏需用 removeAllActive()
    .then(({ removeAllActive }) => removeAllActive())
    .catch((err) => {
      logger.warn('清理系统通知失败:', err)
    })
}

/**
 * 启动应用前后台状态追踪（全局只注册一次）。
 *
 * 原生事件监听异步注册，失败只记日志；页面可见性作为桌面/浏览器的兜底，在读取时动态判定。
 */
export function initAppForegroundTracking(): void {
  if (initialized) {
    return
  }
  initialized = true

  if (!hasTauriRuntime()) {
    return
  }

  // 冷启动后通知栏可能还留着上一次进程的通知，进入应用即清空
  clearSystemNotifications()

  if (isDesktop() && typeof window !== 'undefined') {
    const syncDesktopFocus = (focused: boolean) => {
      desktopWindowBlurred = !focused
    }
    desktopWindowBlurred = document.visibilityState === 'hidden' || !document.hasFocus()
    window.addEventListener('blur', () => syncDesktopFocus(false))
    window.addEventListener('focus', () => syncDesktopFocus(true))
    import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => {
        const win = getCurrentWindow()
        void win
          .isFocused()
          .then((focused) => syncDesktopFocus(focused))
          .catch((err) => logger.warn('读取桌面窗口焦点状态失败:', err))
        void win
          .onFocusChanged(({ payload: focused }) => syncDesktopFocus(focused))
          .catch((err) => logger.warn('监听桌面窗口焦点变化失败:', err))
      })
      .catch((err) => logger.warn('加载 Tauri 窗口模块失败:', err))
  }

  import('@tauri-apps/api/event')
    .then(({ listen }) => {
      void listen('system-backgrounded', () => {
        nativeBackgrounded = true
      }).catch((err) => {
        logger.warn('监听 system-backgrounded 事件失败:', err)
      })
      void listen('system-resumed', () => {
        nativeBackgrounded = false
        clearSystemNotifications()
      }).catch((err) => {
        logger.warn('监听 system-resumed 事件失败:', err)
      })
    })
    .catch((err) => {
      logger.warn('加载 Tauri 事件模块失败:', err)
    })
}
