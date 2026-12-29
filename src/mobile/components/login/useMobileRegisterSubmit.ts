import type { ComputedRef, Ref } from 'vue'
import type { RegisterUserReq } from '@/services/types'
import type { Logger } from '@/utils/Logger'
import { padZero } from '@/utils/StringUtils'

const GENERAL_USER_SYSTEM_TYPE = 2

interface SessionActions {
  register: (
    nickName: string,
    password: string,
    session?: string,
    authType?: string,
    uuid?: string,
    clientSecret?: string
  ) => Promise<unknown>
  registerWithCaptcha: (nickName: string, password: string, captchaId: string, code: string) => Promise<unknown>
  requestEmailToken: (email: string, type: number) => Promise<{ sid: string; client_secret: string }>
  submitEmailToken: (code: string, clientSecret: string, sessionId: string) => Promise<unknown>
}

interface UseMobileRegisterSubmitOptions {
  t: (key: string, named?: Record<string, unknown>) => string
  showFeedback: (message: string, type: 'success' | 'error' | 'warning' | 'info') => void
  logger: Logger
  actions: SessionActions
  registerInfo: Ref<RegisterUserReq>
  registerLoading: Ref<boolean>
  sendCodeLoading: Ref<boolean>
  emailSessionId: Ref<string>
  emailClientSecret: Ref<string>
  smsCaptchaId: Ref<string>
  smsCode: Ref<string>
  sendCodeCountdown: Ref<number>
  startSendCodeCountdown: () => void
  isEmailValid: ComputedRef<boolean>
  isStep2Valid: ComputedRef<boolean>
  onRegistered: (account: string) => void
}

/** 移动端注册流程的三个提交入口（短信验证码 / 免验证 / 邮箱验证完成）。 */
export function useMobileRegisterSubmit(options: UseMobileRegisterSubmitOptions) {
  const {
    t,
    showFeedback,
    logger,
    actions,
    registerInfo,
    registerLoading,
    sendCodeLoading,
    emailSessionId,
    emailClientSecret,
    smsCaptchaId,
    smsCode,
    sendCodeCountdown,
    startSendCodeCountdown,
    isEmailValid,
    isStep2Valid,
    onRegistered
  } = options

  const applyRandomAvatar = () => {
    registerInfo.value.systemType = GENERAL_USER_SYSTEM_TYPE
    const avatarNum = Math.floor(Math.random() * 21) + 1
    registerInfo.value.avatar = padZero(avatarNum, 3)
  }

  /** 短信验证码注册：captcha_id + code 由后端 /register 单次校验消费 */
  const handleSmsCaptchaRegister = async () => {
    if (registerLoading.value) return
    try {
      registerLoading.value = true
      applyRandomAvatar()

      await actions.registerWithCaptcha(
        registerInfo.value.nickName,
        registerInfo.value.password,
        smsCaptchaId.value.trim(),
        smsCode.value.trim()
      )

      showFeedback(t('login.mobile.register_success'), 'success')
      onRegistered(registerInfo.value.nickName)
    } catch (error) {
      showFeedback(error instanceof Error && error.message ? error.message : t('login.mobile.register_fail'), 'error')
      logger.error('Registration failed:', error)
    } finally {
      registerLoading.value = false
    }
  }

  /** 服务端未声明邮箱身份阶段时的免验证直注册 */
  const handleDirectRegister = async () => {
    if (registerLoading.value) return
    try {
      registerLoading.value = true
      applyRandomAvatar()

      await actions.register(registerInfo.value.nickName, registerInfo.value.password)

      showFeedback(t('login.mobile.register_success'), 'success')
      onRegistered(registerInfo.value.nickName || registerInfo.value.email)
    } catch (error) {
      showFeedback(error instanceof Error && error.message ? error.message : t('login.mobile.register_fail'), 'error')
      logger.error('Registration failed:', error)
    } finally {
      registerLoading.value = false
    }
  }

  const handleSendEmailCode = async () => {
    if (!isEmailValid.value) {
      showFeedback(t('login.mobile.email_invalid'), 'warning')
      return
    }
    if (sendCodeCountdown.value > 0 || sendCodeLoading.value) return

    sendCodeLoading.value = true
    try {
      const result = await actions.requestEmailToken(registerInfo.value.email, 1)
      emailSessionId.value = result.sid
      emailClientSecret.value = result.client_secret
      showFeedback(t('login.mobile.code_sent_email'), 'success')
      startSendCodeCountdown()
    } catch (error) {
      logger.error(t('login.mobile.code_send_failed_with_reason', { reason: error }))
      showFeedback(
        error instanceof Error && error.message ? error.message : t('login.mobile.code_send_failed_retry'),
        'error'
      )
    } finally {
      sendCodeLoading.value = false
    }
  }

  const handleRegisterComplete = async () => {
    if (!isStep2Valid.value) {
      showFeedback(t('login.mobile.complete_info_before_register'), 'warning')
      return
    }

    try {
      registerLoading.value = true
      registerInfo.value.email = registerInfo.value.email.trim()
      registerInfo.value.code = registerInfo.value.code.trim()
      applyRandomAvatar()

      await actions.submitEmailToken(registerInfo.value.code, emailClientSecret.value, emailSessionId.value)

      await actions.register(
        registerInfo.value.nickName,
        registerInfo.value.password,
        emailSessionId.value,
        'm.login.email.identity',
        undefined,
        emailClientSecret.value
      )

      showFeedback(t('login.mobile.register_success'), 'success')
      onRegistered(registerInfo.value.nickName || registerInfo.value.email)
    } catch (error) {
      showFeedback(error instanceof Error && error.message ? error.message : t('login.mobile.register_fail'), 'error')
      logger.error('Registration failed:', error)
    } finally {
      registerLoading.value = false
    }
  }

  return { handleSmsCaptchaRegister, handleDirectRegister, handleSendEmailCode, handleRegisterComplete }
}
