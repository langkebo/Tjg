import type { PlatformBoot } from '@/platform/contracts'

/**
 * 桌面端启动差异点：tauri-plugin-notification 2.4.x 桌面端仅实现通知权限/发送命令，
 * 未实现 `register_listener` / `remove_active`（移动端命令）。此前在此注册 onAction 会持续产生
 * `registerListener not allowed by ACL` WARN 且点击事件实际不可用；桌面通知点击/清理交由系统处理，
 * 待插件桌面端支持后再恢复跳转能力。
 */
export const desktopPlatformBoot: PlatformBoot = {
  afterPlatformInitialize: () => {}
}
