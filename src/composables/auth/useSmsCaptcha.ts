import { computed, onScopeDispose, type Ref, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { MatrixAuthService } from '@/services/matrix/auth/MatrixAuthService'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('useSmsCaptcha')

/** 后端注册验证码类型：短信 */
export const SMS_CAPTCHA_TYPE = 'sms'
/** 短信验证码发送冷却时间（秒） */
export const SMS_CAPTCHA_COOLDOWN_SECONDS = 60
const SMS_PHONE_PATTERN = /^1[3-9]\d{9}$/
const SMS_CODE_PATTERN = /^\d{6}$/

export function isValidSmsPhone(value: string): boolean {
  return SMS_PHONE_PATTERN.test(value.trim())
}

export function isValidSmsCode(value: string): boolean {
  return SMS_CODE_PATTERN.test(value.trim())
}

export interface UseSmsCaptchaOptions {
  /** 手机号（可由父组件 v-model:target 传入） */
  target?: Ref<string>
  /** 验证码（可由父组件 v-model:code 传入） */
  code?: Ref<string>
  /** 后端下发的 captcha_id（可由父组件 v-model:captchaId 传入） */
  captchaId?: Ref<string>
  /** 冷却秒数，默认 60 */
  cooldownSeconds?: number
}

/**
 * 注册短信验证码逻辑：
 * - 仅调用 /register/captcha/send 获取 captcha_id 与倒计时，不在注册前调用 /captcha/verify；
 * - 后端注册接口会单次消费 captcha_id + code，因此提交注册时把两者放进 auth 载荷。
 */
export function useSmsCaptcha(options: UseSmsCaptchaOptions = {}) {
  const { t } = useI18n()
  const { showFeedback } = useActionFeedback()

  const target = options.target ?? ref('')
  const code = options.code ?? ref('')
  const captchaId = options.captchaId ?? ref('')
  const cooldownSeconds = options.cooldownSeconds ?? SMS_CAPTCHA_COOLDOWN_SECONDS

  const sending = ref(false)
  const countdown = ref(0)
  const errorMessage = ref<string | null>(null)

  let timer: ReturnType<typeof setInterval> | null = null

  const stopCountdown = (): void => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    countdown.value = 0
  }

  const startCountdown = (): void => {
    stopCountdown()
    countdown.value = cooldownSeconds
    timer = setInterval(() => {
      countdown.value -= 1
      if (countdown.value <= 0) {
        stopCountdown()
      }
    }, 1000)
  }

  const isPhoneValid = computed(() => isValidSmsPhone(target.value))
  const isCodeValid = computed(() => isValidSmsCode(code.value))
  const isValid = computed(() => isPhoneValid.value && isCodeValid.value && !!captchaId.value.trim())

  const validatePhone = (): boolean => {
    if (!isPhoneValid.value) {
      errorMessage.value = t('captcha.phone_invalid')
      return false
    }
    errorMessage.value = null
    return true
  }

  const send = async (): Promise<boolean> => {
    if (sending.value || countdown.value > 0) return false
    if (!validatePhone()) {
      showFeedback(errorMessage.value ?? t('captcha.phone_invalid'), 'warning')
      return false
    }

    sending.value = true
    errorMessage.value = null
    try {
      const result = await MatrixAuthService.sendCaptcha(SMS_CAPTCHA_TYPE, target.value.trim())
      captchaId.value = result.captchaId
      code.value = ''
      startCountdown()
      showFeedback(t('captcha.status_sent'), 'success')
      return true
    } catch (err) {
      logger.error('发送短信验证码失败', err)
      errorMessage.value = err instanceof Error && err.message ? err.message : t('captcha.send_failed')
      showFeedback(errorMessage.value, 'error')
      return false
    } finally {
      sending.value = false
    }
  }

  const reset = (): void => {
    target.value = ''
    code.value = ''
    captchaId.value = ''
    errorMessage.value = null
    stopCountdown()
  }

  // 手机号变更后旧的 captcha_id / 验证码与倒计时全部失效，避免提交错配的 captchaId
  watch(
    target,
    () => {
      captchaId.value = ''
      code.value = ''
      errorMessage.value = null
      stopCountdown()
    },
    { flush: 'sync' }
  )

  onScopeDispose(() => {
    stopCountdown()
  })

  return {
    target,
    code,
    captchaId,
    sending,
    countdown,
    errorMessage,
    isPhoneValid,
    isCodeValid,
    isValid,
    validatePhone,
    send,
    reset,
    stopCountdown
  }
}
