import type { Ref } from 'vue'
import { resolveDisplayMessage, toAppError } from '@/common/errors'
import type { useSessionActions } from '@/composables/user/useSessionActions'
import { saveMatrixSessionEndpointConfig } from '@/services/backend'
import type { RegisterUserReq } from '@/services/types.ts'
import { padZero } from '@/utils/StringUtils'

interface RegisterSubmitOptions {
  t: (key: string) => string
  info: RegisterUserReq
  emailCode: Ref<string>
  emailCodeModal: Ref<boolean>
  emailSessionId: Ref<string>
  emailClientSecret: Ref<string>
  registerLoading: Ref<boolean>
  confirmPassword: Ref<string>
  smsCaptchaId: Ref<string>
  smsCode: Ref<string>
  matrixEndpointConfig: { homeserverUrl: string; identityServerUrl: string }
  showFeedback: (message: string, type: 'success' | 'error' | 'warning' | 'info') => void
  sessionActions: ReturnType<typeof useSessionActions>
}

/** 桌面注册窗口的邮箱/短信/免邮箱注册与登录切换逻辑。 */
export function useRegisterSubmit(options: RegisterSubmitOptions) {
  const {
    t,
    info,
    emailCode,
    emailCodeModal,
    emailSessionId,
    emailClientSecret,
    registerLoading,
    confirmPassword,
    smsCaptchaId,
    smsCode,
    matrixEndpointConfig,
    showFeedback,
    sessionActions
  } = options
  const {
    register: registerAccount,
    registerWithCaptcha,
    submitEmailToken,
    restoreWithAccessToken,
    loginWithPassword
  } = sessionActions
  const GENERAL_USER_SYSTEM_TYPE = 2

  const getErrorMessage = (error: unknown, fallback: string) => {
    // 按 errcode 映射为本地化文案；无映射时不再直接抛 SDK 英文原文
    const appError = toAppError(error)
    return appError.i18nKey ? resolveDisplayMessage(appError, t) : fallback
  }

  const finishRegistrationAndEnterHome = async (registerResult: Awaited<ReturnType<typeof registerAccount>>) => {
    const account = info.nickName.trim()
    const displayName = account

    if (registerResult.user_id && registerResult.access_token) {
      saveMatrixSessionEndpointConfig({
        homeserverUrl: matrixEndpointConfig.homeserverUrl,
        identityServerUrl: matrixEndpointConfig.identityServerUrl
      })
      await restoreWithAccessToken({
        uid: registerResult.user_id,
        accessToken: registerResult.access_token,
        refreshToken: registerResult.refresh_token,
        account,
        displayName,
        avatar: info.avatar,
        client: 'PC',
        persistTokens: true,
        bootstrapAfterRestore: true
      })
    } else {
      await loginWithPassword({
        username: account,
        password: info.password,
        homeserverUrl: matrixEndpointConfig.homeserverUrl,
        identityServerUrl: matrixEndpointConfig.identityServerUrl,
        deviceName: 'Tjg Client',
        account,
        displayName,
        avatar: info.avatar,
        client: 'PC'
      })
    }

    await sessionActions.completeDesktopLoginTransition()
  }

  /** 生成随机头像 */
  const generateRandomAvatar = () => {
    const avatarNum = Math.floor(Math.random() * 21) + 1
    return padZero(avatarNum, 3)
  }

  /** 无邮箱直接注册 */
  const handleDirectRegister = async () => {
    registerLoading.value = true
    try {
      info.systemType = GENERAL_USER_SYSTEM_TYPE
      info.avatar = generateRandomAvatar()

      const registerResult = await registerAccount(info.nickName.trim(), info.password)
      await finishRegistrationAndEnterHome(registerResult)
      showFeedback(t('auth.register.messages.register_success'), 'success')
    } catch (error) {
      showFeedback(getErrorMessage(error, t('auth.register.messages.register_fail')), 'error')
    } finally {
      registerLoading.value = false
    }
  }

  /** 短信验证码注册：captcha_id + code 由后端 /register 单次校验消费 */
  const handleSmsCaptchaRegister = async () => {
    registerLoading.value = true
    try {
      info.systemType = GENERAL_USER_SYSTEM_TYPE
      info.avatar = generateRandomAvatar()

      const registerResult = await registerWithCaptcha(
        info.nickName.trim(),
        info.password,
        smsCaptchaId.value.trim(),
        smsCode.value.trim()
      )
      await finishRegistrationAndEnterHome(registerResult)
      showFeedback(t('auth.register.messages.register_success'), 'success')
    } catch (error) {
      showFeedback(getErrorMessage(error, t('auth.register.messages.register_fail')), 'error')
    } finally {
      registerLoading.value = false
    }
  }

  /** 邮箱注册 */
  const register = async () => {
    registerLoading.value = true

    info.email = info.email.trim()
    info.code = emailCode.value.trim()
    info.confirmPassword = confirmPassword.value

    try {
      info.systemType = GENERAL_USER_SYSTEM_TYPE
      info.avatar = generateRandomAvatar()

      if (emailSessionId.value && emailClientSecret.value && info.code) {
        await submitEmailToken(info.code, emailClientSecret.value, emailSessionId.value)
      }

      const registerResult = await registerAccount(
        info.nickName.trim(),
        info.password,
        emailSessionId.value || undefined,
        emailSessionId.value ? 'm.login.email.identity' : undefined,
        undefined,
        emailClientSecret.value || undefined
      )
      await finishRegistrationAndEnterHome(registerResult)
      showFeedback(t('auth.register.messages.register_success'), 'success')

      emailCodeModal.value = false
    } catch (error) {
      showFeedback(getErrorMessage(error, t('auth.register.messages.register_fail')), 'error')
    } finally {
      registerLoading.value = false
    }
  }

  return { getErrorMessage, generateRandomAvatar, handleDirectRegister, handleSmsCaptchaRegister, register }
}
