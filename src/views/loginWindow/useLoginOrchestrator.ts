import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { useNetwork } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { type DriverStepConfig, useDriver } from '@/composables/common/useDriver'
import { useWindow } from '@/composables/common/useWindow'
import { reportMatrixHomeserver } from '@/services/backend/tauriCommand'
import { MatrixAuthService } from '@/services/matrix/auth/MatrixAuthService'
import {
  ensureClientClockCalibrated,
  reportClientDeviceIdentityHealth
} from '@/services/matrix/network/clientAuthProof'
import { useLoginFlow } from '@/shared/composables/useLoginFlow'
import { useGuideStore } from '@/stores/domains/settings/guide'
import { useSettingStore } from '@/stores/domains/settings/setting'
import { useLoginHistoriesStore } from '@/stores/domains/user/loginHistory'
import { useUserStore } from '@/stores/domains/user/user'
import { useGlobalStore } from '@/stores/domains/widget/global'
import { hasTauriRuntime, isE2EMode } from '@/utils/AppHarness'
import { createLogger } from '@/utils/Logger'
import { isDesktop, isMac } from '@/utils/PlatformConstants'
import { useTimerManager } from '@/utils/TimerManager'
import { useAutoLogin } from './hooks/useAutoLogin'

const logger = createLogger('LoginOrchestrator')

export function useLoginOrchestrator() {
  const { t } = useI18n()
  const timerManager = useTimerManager()
  const settingStore = useSettingStore()
  const userStore = useUserStore()
  const globalStore = useGlobalStore()
  const guideStore = useGuideStore()
  const { isTrayMenuShow } = storeToRefs(globalStore)
  const { isGuideCompleted } = storeToRefs(guideStore)
  const { isOnline } = useNetwork()
  const loginHistoriesStore = useLoginHistoriesStore()
  const { loginHistories } = storeToRefs(loginHistoriesStore)
  const { createModalWindow, getWindowPayload } = useWindow()

  const {
    normalLogin,
    guestLogin,
    retryLogin,
    selectAccount: giveAccount,
    loading,
    loginText,
    loginDisabled,
    loginStatus,
    lastLoginError,
    passwordLoginSupported,
    passwordLoginNotice,
    loadLoginFlowTypes,
    mfaRequired,
    mfaError,
    submitMfaCode,
    cancelMfa,
    info: loginInfo,
    uiState,
    homeserverUrl,
    identityServerUrl,
    commitSelectedHomeserver
  } = useLoginFlow()

  const protocol = ref(true)
  const showServerConfig = ref(false)
  const isJumpDirectly = ref(false)
  const isDesktopClient = isDesktop()
  /** 服务端是否支持访客注册（探测通过才渲染入口，避免死按钮） */
  const guestSupported = ref(false)

  const detectGuestSupport = async () => {
    try {
      guestSupported.value = await MatrixAuthService.getGuestSupport()
    } catch (error) {
      logger.info('访客能力探测失败，隐藏入口:', error)
      guestSupported.value = false
    }
  }

  // 用户修改登录框/服务器配置后，同步持久化并刷新登录方式、访客能力与时钟校准，
  // 保证登录、注册、扫码、找回密码等入口都使用同一个自定义服务器。
  let serverSelectionTimer: ReturnType<typeof setTimeout> | undefined
  watch(homeserverUrl, (url) => {
    if (serverSelectionTimer) clearTimeout(serverSelectionTimer)
    if (!url.trim()) return
    serverSelectionTimer = setTimeout(async () => {
      const savedHomeserver = await commitSelectedHomeserver(true)
      if (!savedHomeserver) return
      void reportMatrixHomeserver(savedHomeserver)
      void ensureClientClockCalibrated(savedHomeserver)
      void detectGuestSupport()
      void loadLoginFlowTypes()
    }, 500)
  })

  const { startAutoLoginCountdown, cancelAutoLogin, clearAutoLoginTimer, handleAutoLoginActivity, triggerAutoLogin } =
    useAutoLogin({
      uiState,
      normalLogin,
      timerManager
    })

  const cancelAutoLoginAndShowManual = () => {
    cancelAutoLogin()
    uiState.value = 'manual'
    loginHistories.value.length > 0 && giveAccount(loginHistories.value[0])
  }

  const removeStoredAccount = () => {
    const storedUserInfo = userStore.userInfo
    if (storedUserInfo) {
      const matchedHistory = loginHistories.value.find(
        (item) => item.uid === storedUserInfo.uid || item.account === storedUserInfo.account
      )
      if (matchedHistory) {
        loginHistoriesStore.removeLoginHistory(matchedHistory)
      }
    }
    localStorage.removeItem('TOKEN')
    localStorage.removeItem('REFRESH_TOKEN')
    userStore.userInfo = undefined
    settingStore.setAutoLogin(false)
    cancelAutoLoginAndShowManual()
  }

  const openRemoteLoginModal = async (ip?: string, reason?: string) => {
    if (!isDesktop()) {
      return
    }
    const payloadIp = ip ?? t('login.remote_login.unknown_ip')
    const isRevoked = reason === 'M_CLIENT_REVOKED'
    await createModalWindow(
      isRevoked ? t('login.remote_login.revoked_title') : t('login.remote_login.title'),
      'modal-remoteLogin',
      350,
      310,
      'login',
      {
        ip: payloadIp,
        ...(reason ? { reason } : {})
      },
      {
        minWidth: 350,
        minHeight: 310
      }
    )
  }

  const handlePendingRemoteLoginPayload = async () => {
    if (!isDesktop() || !hasTauriRuntime()) {
      return
    }
    try {
      const payload = await getWindowPayload<{ remoteLogin?: { ip?: string; reason?: string } }>('login')
      if (payload?.remoteLogin) {
        openRemoteLoginModal(payload.remoteLogin.ip, payload.remoteLogin.reason)
      }
    } catch (error) {
      logger.error('处理异地登录载荷失败:', error)
    }
  }

  const openServiceAgreement = async () => {
    await createModalWindow(t('login.service_agreement_title'), 'modal-serviceAgreement', 600, 600, 'login')
  }

  const openPrivacyAgreement = async () => {
    await createModalWindow(t('login.privacy_policy_title'), 'modal-privacyAgreement', 600, 600, 'login')
  }

  const driverSteps = computed<DriverStepConfig[]>(() => [
    {
      element: '.welcome',
      popover: {
        title: t('login.guide.welcome.title'),
        description: t('login.guide.welcome.desc'),
        side: 'bottom',
        align: 'center'
      }
    },
    {
      element: '.agreement',
      popover: {
        title: t('login.guide.privacy.title'),
        description: t('login.guide.privacy.desc'),
        onNextClick: () => {
          if (isMac()) {
            moreShow.value = true
          }
        }
      }
    },
    {
      element: '.network',
      popover: {
        title: t('login.guide.network.title'),
        description: t('login.guide.network.desc'),
        onNextClick: () => {
          moreShow.value = true
        }
      }
    },
    {
      element: '.register',
      popover: {
        title: t('login.guide.register.title'),
        description: t('login.guide.register.desc')
      }
    }
  ])

  const driverConfig = computed(() => ({
    nextBtnText: t('login.guide.actions.next'),
    prevBtnText: t('login.guide.actions.prev'),
    doneBtnText: t('login.guide.actions.done'),
    progressText: t('login.guide.actions.progress', {
      current: '{{current}}',
      total: '{{total}}'
    })
  }))

  const moreShow = ref(false)
  const { startTour, reinitialize } = useDriver(driverSteps.value, driverConfig.value)

  watch([driverSteps, driverConfig], ([steps, config]) => {
    reinitialize(steps, config)
  })

  watchEffect(() => {
    if (uiState.value === 'auto') {
      loginDisabled.value = !isOnline.value || !userStore.userInfo?.account
      return
    }
    loginDisabled.value = !(
      loginInfo.value.account &&
      loginInfo.value.password &&
      protocol.value &&
      isOnline.value &&
      passwordLoginSupported.value
    )
  })

  watch(
    () => uiState.value,
    (state) => {
      if (state !== 'auto') {
        clearAutoLoginTimer()
      }
    }
  )

  watch(
    () => settingStore.autoLoginEnabled,
    (isAuto) => {
      if (!isAuto) {
        clearAutoLoginTimer()
      }
    }
  )

  watch(isOnline, (v) => {
    loginDisabled.value = !v || (uiState.value !== 'auto' && !passwordLoginSupported.value)
    loginText.value = v ? t('login.button.login.default') : t('login.button.login.network_error')
  })

  const enterKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !loginDisabled.value) {
      normalLogin('PC', true, false)
    }
  }

  const init = async () => {
    globalStore.updateCurrentSessionRoomId('')
    await handlePendingRemoteLoginPayload()
    isTrayMenuShow.value = false

    if (!settingStore.autoLoginEnabled) {
      uiState.value = 'manual'
      localStorage.removeItem('TOKEN')
      localStorage.removeItem('REFRESH_TOKEN')
    }
  }

  const mount = async () => {
    if (!isGuideCompleted.value && !isE2EMode()) {
      startTour()
    }

    // 登录前主动校时与设备密钥健康上报：避免首个 Proof 请求因时钟偏差必然失败，
    // 并让后续登录/refresh 携带 X-Tjg-Key-Backing（F-07）。
    void ensureClientClockCalibrated(homeserverUrl.value)
    void reportClientDeviceIdentityHealth()
    // 能力探测不阻塞登录页展示；探测未完成/失败时入口保持隐藏
    void detectGuestSupport()
    // 登录页按服务端 /login flows 门控密码登录；请求失败保留兜底
    void loadLoginFlowTypes()

    if (hasTauriRuntime()) {
      const currentWindow = getCurrentWebviewWindow()
      if (!isJumpDirectly.value && currentWindow.label === 'login') {
        await currentWindow.show()
      }
    }

    if (settingStore.autoLoginEnabled) {
      uiState.value = 'auto'
      startAutoLoginCountdown()
    } else {
      uiState.value = 'manual'
      loginHistories.value.length > 0 && giveAccount(loginHistories.value[0])
    }

    window.addEventListener('keyup', enterKey)
    if (isDesktopClient) {
      window.addEventListener('pointerdown', handleAutoLoginActivity, true)
      window.addEventListener('keydown', handleAutoLoginActivity, true)
    }
  }

  const cleanup = () => {
    if (serverSelectionTimer) clearTimeout(serverSelectionTimer)
    window.removeEventListener('keyup', enterKey)
    if (isDesktopClient) {
      window.removeEventListener('pointerdown', handleAutoLoginActivity, true)
      window.removeEventListener('keydown', handleAutoLoginActivity, true)
    }
    clearAutoLoginTimer()
  }

  return {
    normalLogin,
    guestLogin,
    guestSupported,
    retryLogin,
    loading,
    loginText,
    loginDisabled,
    loginStatus,
    lastLoginError,
    passwordLoginNotice,
    mfaRequired,
    mfaError,
    submitMfaCode,
    cancelMfa,
    loginInfo,
    uiState,
    protocol,
    homeserverUrl,
    identityServerUrl,
    commitSelectedHomeserver,
    showServerConfig,
    moreShow,
    triggerAutoLogin,
    cancelAutoLoginAndShowManual,
    removeStoredAccount,
    giveAccount,
    openServiceAgreement,
    openPrivacyAgreement,
    init,
    mount,
    cleanup
  }
}
