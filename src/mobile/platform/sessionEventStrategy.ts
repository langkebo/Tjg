import type { SessionEventStrategy } from '@/platform/contracts'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('MobileSessionEvent')

/**
 * 移动端会话事件策略。
 * 来电统一走 Matrix Call.incoming（useVoIPIncomingCall → RtcCallFloatCell），旧 WS 链路忽略；
 * 远端登录失效原地弹 Vant 对话框并回到移动端登录页。
 */
export const mobileSessionEventStrategy: SessionEventStrategy = {
  handleLegacyVideoCall: () => {},

  handleRemoteLoginExpired: async ({ reason, logout, onLoggedOut }) => {
    try {
      await logout()
      onLoggedOut()
      const isRevoked = reason === 'M_CLIENT_REVOKED'
      logger.info(isRevoked ? '客户端设备已被吊销，已重置本机设备身份' : '账号在其他设备登录')
      const router = await import('@/router')
      await router.default.replace('/mobile/login')
      const { showDialog } = await import('vant')
      await import('vant/es/dialog/style')
      showDialog({
        title: isRevoked ? '设备已被吊销' : '登录失效',
        message: isRevoked
          ? '当前设备已被吊销，已重置本机设备身份，请重新登录并重新绑定设备'
          : '您的账号已在其他设备登录，请重新登录',
        confirmButtonText: '我知道了',
        showCancelButton: false,
        closeOnClickOverlay: false,
        closeOnPopstate: false,
        allowHtml: false
      })
    } catch (error) {
      logger.error('处理token过期失败：', error)
    }
  }
}
