import type { Ref } from 'vue'
import { discoverAndSaveMatrixEndpoints } from '@/services/backend'
import {
  isPotentialHomeserverInput,
  normalizeHttpUrl,
  saveMatrixHomeserverUrl,
  saveMatrixIdentityServerUrl,
  saveMatrixSessionEndpointConfig
} from '@/services/backend/config'
import { reportMatrixHomeserver } from '@/services/backend/tauriCommand'
import { ensureClientClockCalibrated } from '@/services/matrix/network/clientAuthProof'
import { ensureAppStateReady } from '@/utils/AppStateReady'

interface LoginServerEndpointOptions {
  homeserverUrl: Ref<string>
  identityServerUrl: Ref<string>
  loading: Ref<boolean>
  loginDisabled: Ref<boolean>
  loginText: Ref<string>
  uiState: Ref<'manual' | 'auto'>
  isOnline: Ref<boolean>
  showFeedback: (message: string, type: 'warning') => void
  t: (key: string) => string
  logger: { error: (message: string, ...args: unknown[]) => void }
}

export function useLoginServerEndpoint(options: LoginServerEndpointOptions) {
  const {
    homeserverUrl,
    identityServerUrl,
    loading,
    loginDisabled,
    loginText,
    uiState,
    isOnline,
    showFeedback,
    t,
    logger
  } = options

  /**
   * 校验并持久化登录框当前填写的服务器地址，返回归一化后的 homeserver。
   * 裸域名会通过 .well-known 发现并回退到自身 https 地址，避免沿用默认服务器。
   */
  const commitSelectedHomeserver = async (silent = false): Promise<string | null> => {
    const raw = homeserverUrl.value.trim()
    if (!raw) {
      if (!silent) showFeedback(t('login.server_config.homeserver_empty'), 'warning')
      return null
    }
    if (!isPotentialHomeserverInput(raw)) {
      if (!silent) showFeedback(t('login.server_config.homeserver_invalid'), 'warning')
      return null
    }

    if (/^https?:\/\//i.test(raw)) {
      const normalized = normalizeHttpUrl(raw)
      const currentIdentity = identityServerUrl.value.trim()
      // 切换到 HTTPS homeserver 时，旧的明文 http identity 会被客户端以
      // Insecure idBaseUrl 拒绝；清空后由 SDK 按当前 homeserver 推导 identity。
      const resetInsecureIdentity = normalized.startsWith('https://') && currentIdentity.startsWith('http://')
      const normalizedIdentity = saveMatrixIdentityServerUrl(resetInsecureIdentity ? '' : currentIdentity)
      homeserverUrl.value = normalized
      identityServerUrl.value = normalizedIdentity
      saveMatrixHomeserverUrl(normalized)
      saveMatrixSessionEndpointConfig({ homeserverUrl: normalized, identityServerUrl: normalizedIdentity })
      return normalized
    }

    try {
      const discovery = await discoverAndSaveMatrixEndpoints(raw, {
        identityServerUrl: identityServerUrl.value
      })
      homeserverUrl.value = discovery.homeserverUrl
      identityServerUrl.value = discovery.identityServerUrl
      saveMatrixSessionEndpointConfig({
        homeserverUrl: discovery.homeserverUrl,
        identityServerUrl: discovery.identityServerUrl
      })
      return discovery.homeserverUrl
    } catch (error) {
      logger.error('解析登录服务器地址失败:', error)
      if (!silent) showFeedback(t('login.server_config.homeserver_invalid'), 'warning')
      return null
    }
  }

  const prepareSelectedHomeserver = async (): Promise<string | null> => {
    const selectedHomeserver = await commitSelectedHomeserver()
    if (!selectedHomeserver) {
      loading.value = false
      loginDisabled.value = !isOnline.value
      loginText.value = isOnline.value ? t('login.button.login.default') : t('login.button.login.network_error')
      uiState.value = 'manual'
      return null
    }
    await ensureAppStateReady()
    // 先同步 mTLS 主机名单，再发起登录/校时请求，避免用户修改登录框服务器地址后
    // 请求早于配置到达而返回 M_CLIENT_FORBIDDEN。
    await reportMatrixHomeserver(selectedHomeserver)
    // 登录前主动校准客户端时钟偏移，避免设备时间偏差导致首个 Proof 请求先失败一次。
    await ensureClientClockCalibrated(selectedHomeserver)
    return selectedHomeserver
  }

  return { commitSelectedHomeserver, prepareSelectedHomeserver }
}
