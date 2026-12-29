import { onAction } from '@tauri-apps/plugin-notification'
import type { PlatformBoot } from '@/platform/contracts'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('DesktopNotificationAction')

/** 桌面端系统通知点击：按通知载荷中的 roomId 恢复窗口并跳转到对应会话 */
const startDesktopNotificationAction = (): void => {
  if (!hasTauriRuntime()) return
  void onAction((payload) => {
    const extra = (payload as { extra?: Record<string, unknown> } | null)?.extra
    const roomId = typeof extra?.roomId === 'string' ? extra.roomId : ''
    if (!roomId) return
    void import('@tauri-apps/api/window')
      .then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow()
        await win.show().catch(() => {})
        await win.setFocus().catch(() => {})
      })
      .catch(() => {})
    void import('@/router')
      .then(({ default: router }) => router.isReady().then(() => router.push({ name: 'message', params: { roomId } })))
      .catch((err) => logger.warn('通知点击跳转失败:', err))
  }).catch((err) => {
    logger.warn('注册桌面通知点击监听失败:', err)
  })
}

/**
 * 桌面端启动差异点：调试控制台与首屏完成信号均由别处负责，这里仅补充通知点击跳转。
 */
export const desktopPlatformBoot: PlatformBoot = {
  afterPlatformInitialize: () => {
    startDesktopNotificationAction()
  }
}
