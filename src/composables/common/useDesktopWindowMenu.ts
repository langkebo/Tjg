import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { nextTick } from 'vue'
import router from '@/router'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { createLogger } from '@/utils/Logger'
import { isDesktop } from '@/utils/PlatformConstants'

const logger = createLogger('DesktopWindowMenu')

export const HOME_WINDOW_LABEL_PREFIX = 'windowHome--'

export const buildHomeWindowLabel = (index: number): string => `${HOME_WINDOW_LABEL_PREFIX}${index}`

/**
 * 从已存在的窗口 label 中挑选最小的空闲主窗口序号（主窗口固定为 `home`，序号从 2 开始）。
 */
export const pickNextHomeWindowLabel = (existingLabels: string[]): string => {
  const used = new Set(
    existingLabels
      .filter((label) => label.startsWith(HOME_WINDOW_LABEL_PREFIX))
      .map((label) => Number(label.slice(HOME_WINDOW_LABEL_PREFIX.length)))
      .filter((index) => Number.isInteger(index) && index > 0)
  )
  let next = 2
  while (used.has(next)) next += 1
  return buildHomeWindowLabel(next)
}

/**
 * 打开一个新的主窗口（File > New Window）。
 * 非桌面端 / 非 Tauri 环境降级为跳转消息页。
 */
export const openNewHomeWindow = async (): Promise<WebviewWindow | null> => {
  if (!isDesktop() || !hasTauriRuntime()) {
    await router.push('/message')
    return null
  }

  try {
    const windows = await WebviewWindow.getAll()
    const label = pickNextHomeWindowLabel(windows.map((win) => win.label))
    const webview = new WebviewWindow(label, {
      title: 'Tjg',
      url: '/message',
      width: 1100,
      height: 720,
      minWidth: 720,
      minHeight: 520,
      resizable: true,
      center: true,
      decorations: true,
      transparent: false,
      visible: true,
      skipTaskbar: false
    })
    await webview.once('tauri://error', (error) => {
      logger.error('新建主窗口失败:', error)
    })
    return webview
  } catch (error) {
    logger.error('新建主窗口异常:', error)
    return null
  }
}

/**
 * File > Open：回到消息页并聚焦会话搜索框。
 */
export const focusSessionSearch = async (): Promise<void> => {
  if (router.currentRoute.value.name !== 'message') {
    await router.push('/message')
  }
  await nextTick()
  window.dispatchEvent(new CustomEvent('search:focus'))
}

export const useDesktopWindowMenu = () => {
  const unlistenFns: UnlistenFn[] = []

  const setupListener = async () => {
    if (!hasTauriRuntime()) return
    try {
      const unlistenNewWindow = await listen('menu:new-window', () => {
        void openNewHomeWindow()
      })
      unlistenFns.push(unlistenNewWindow)

      const unlistenOpen = await listen('menu:open', () => {
        void focusSessionSearch()
      })
      unlistenFns.push(unlistenOpen)
    } catch (error) {
      logger.warn('监听桌面窗口菜单事件失败:', error)
    }
  }

  const cleanupListener = () => {
    unlistenFns.forEach((unlisten) => {
      try {
        unlisten()
      } catch (error) {
        logger.warn('清理桌面窗口菜单监听失败:', error)
      }
    })
    unlistenFns.length = 0
  }

  return { setupListener, cleanupListener }
}
