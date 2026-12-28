import { useRouter } from 'vue-router'
import type { PlatformBoot } from '@/platform/contracts'
import { pinia } from '@/stores'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { invokeSilently } from '@/utils/TauriInvokeHandler'
import { installAndroidBackBridge } from './androidBackBridge'
import { startMobileBadgeSync } from './mobileBadgeSync'
import { startMobileNotificationAction } from './notificationAction'
import { startMobileViewportInsetSync } from './viewportInsets'

const initDebugConsole = (): void => {
  if (process.env.NODE_ENV !== 'development') return
  import('eruda').then((module) => {
    const eruda = 'default' in module ? module.default : module
    eruda.init()
  })
}

const notifyFrontendReady = async (): Promise<void> => {
  if (!hasTauriRuntime()) return
  await invokeSilently('set_complete', { task: 'frontend' })
}

/**
 * 移动端启动差异点：开发期注入 eruda，并在 DOM 就绪后通知原生启动屏放行。
 */
export const mobilePlatformBoot: PlatformBoot = {
  afterPlatformInitialize: () => {
    initDebugConsole()
    startMobileNotificationAction()
    // D-44：Android 10 / WebView 91 的 env(safe-area-inset-*) 恒为 0，用原生 WindowInsets 兜底
    startMobileViewportInsetSync()
    if (document.readyState === 'loading') {
      window.addEventListener('DOMContentLoaded', () => void notifyFrontendReady(), { once: true })
    } else {
      void notifyFrontendReady()
    }
  },
  afterAppSetup: () => {
    startMobileBadgeSync(pinia)
    // F-20：注册物理返回键桥接（根组件 setup 上下文内可安全取到 router）
    installAndroidBackBridge(useRouter())
  }
}
