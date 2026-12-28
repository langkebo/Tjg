import type { Router } from 'vue-router'
import { MOBILE_NAV_ITEMS } from '@/mobile/layout/tabBar/navItems'

/** 根 Tab 页：返回键不再做应用内回退，交由系统把应用退到后台（路径取自 TabBar 源，避免漂移） */
const ROOT_TAB_PATHS = new Set(['/mobile', ...MOBILE_NAV_ITEMS.map((item) => item.path)])
const HOME_PATH = '/mobile/message'

type AndroidBackBridgeWindow = Window & {
  __TJG_ANDROID_BACK__?: () => boolean
}

/**
 * F-20：Android 物理返回键桥接。
 *
 * MainActivity 拦截系统返回键后调用 `window.__TJG_ANDROID_BACK__()`：
 * - 返回 `true`：Web 层已消费（关闭遮罩弹层 / 路由回退 / 深链兜底回首页），原生不退出应用；
 * - 返回 `false`：已在根 Tab 页，交由系统退出到后台。
 *
 * 同时把本次返回派发为 `tjg:android-back` DOM 事件，供扫码页等需要先取消硬件能力的页面监听。
 */
export function installAndroidBackBridge(router: Router): () => void {
  const handleBack = (): boolean => {
    const overlay = document.querySelector<HTMLElement>('.van-overlay')
    if (overlay) {
      overlay.click()
      return true
    }

    const currentPath = router.currentRoute.value.path
    if (ROOT_TAB_PATHS.has(currentPath)) return false

    const historyState = window.history.state as { back?: string | null } | null
    if (historyState?.back) {
      router.back()
    } else {
      // 深链直达详情页时没有应用内历史，回退到消息首页
      void router.replace(HOME_PATH)
    }
    return true
  }

  const targetWindow = window as AndroidBackBridgeWindow
  targetWindow.__TJG_ANDROID_BACK__ = handleBack

  const onNativeBack = (): void => {
    handleBack()
  }
  window.addEventListener('tjg:android-back', onNativeBack)

  return () => {
    if (targetWindow.__TJG_ANDROID_BACK__ === handleBack) {
      delete targetWindow.__TJG_ANDROID_BACK__
    }
    window.removeEventListener('tjg:android-back', onNativeBack)
  }
}
