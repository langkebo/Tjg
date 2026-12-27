import { TauriCommand } from '@/enums'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { createLogger } from '@/utils/Logger'
import { isAndroid } from '@/utils/PlatformConstants'
import { invokeSilently } from '@/utils/TauriInvokeHandler'

const logger = createLogger('MobileViewportInsets')

/** 原生返回的窗口 insets（CSS px，已按 density 换算） */
export interface NativeViewportInsets {
  top?: number
  bottom?: number
  left?: number
  right?: number
  ime?: number
}

const SAFE_AREA_VARIABLES: ReadonlyArray<[keyof NativeViewportInsets, string]> = [
  ['top', '--safe-area-inset-top'],
  ['bottom', '--safe-area-inset-bottom'],
  ['left', '--safe-area-inset-left'],
  ['right', '--safe-area-inset-right']
]

const sanitizeInset = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0

/**
 * 把原生安全区写入根元素 CSS 变量（D-44）。
 *
 * Android 10 / WebView 91 上 `env(safe-area-inset-*)` 恒为 0，需要原生 `WindowInsets`
 * 兜底；只覆盖移动端 Android 路径，iOS 继续走 CSS env()。
 */
export function applySafeAreaInsetVariables(target: HTMLElement, insets: NativeViewportInsets): void {
  for (const [key, variable] of SAFE_AREA_VARIABLES) {
    target.style.setProperty(variable, `${sanitizeInset(insets[key])}px`)
  }
}

/** 读取原生安全区与 IME 高度；非 Tauri 环境返回 null。 */
export const readNativeViewportInsets = (): Promise<NativeViewportInsets | null> =>
  invokeSilently<NativeViewportInsets>(TauriCommand.GET_VIEWPORT_INSETS)

let syncStarted = false

/**
 * 启动安全区同步：启动时拉一次原生 insets，旋转/尺寸变化时重新拉取。
 */
export function startMobileViewportInsetSync(): void {
  if (syncStarted || !isAndroid() || !hasTauriRuntime()) return
  syncStarted = true

  const refresh = (): void => {
    void readNativeViewportInsets()
      .then((insets) => {
        if (insets) applySafeAreaInsetVariables(document.documentElement, insets)
      })
      .catch((err) => {
        logger.warn('同步原生安全区失败:', err)
      })
  }

  refresh()
  window.addEventListener('resize', refresh, { passive: true })
  window.addEventListener('orientationchange', refresh, { passive: true })
}
