import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

const { sendCaptchaMock, showFeedbackMock } = vi.hoisted(() => ({
  sendCaptchaMock: vi.fn(),
  showFeedbackMock: vi.fn()
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key })
}))

vi.mock('@/services/matrix/auth/MatrixAuthService', () => ({
  MatrixAuthService: {
    sendCaptcha: sendCaptchaMock
  }
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({ showFeedback: showFeedbackMock })
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() })
}))

import { isValidSmsCode, isValidSmsPhone, useSmsCaptcha } from '../useSmsCaptcha'

describe('useSmsCaptcha', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sendCaptchaMock.mockResolvedValue({ captchaId: 'cap-1', expiresIn: 300, captchaType: 'sms' })
  })

  it('校验手机号与 6 位数字验证码格式', () => {
    expect(isValidSmsPhone('13800138000')).toBe(true)
    expect(isValidSmsPhone('12800138000')).toBe(false)
    expect(isValidSmsPhone('1380013800')).toBe(false)
    expect(isValidSmsCode('123456')).toBe(true)
    expect(isValidSmsCode('12345')).toBe(false)
    expect(isValidSmsCode('12345a')).toBe(false)
  })

  it('发送短信验证码后写入 captchaId、清空验证码并启动 60s 倒计时', async () => {
    const scope = effectScope()
    const captcha = scope.run(() => useSmsCaptcha())!
    captcha.target.value = '13800138000'
    captcha.code.value = '123456'

    const ok = await captcha.send()

    expect(ok).toBe(true)
    expect(sendCaptchaMock).toHaveBeenCalledWith('sms', '13800138000')
    expect(captcha.captchaId.value).toBe('cap-1')
    expect(captcha.code.value).toBe('')
    expect(captcha.countdown.value).toBe(60)
    expect(captcha.isValid.value).toBe(false)
    expect(showFeedbackMock).toHaveBeenCalledWith('captcha.status_sent', 'success')
    scope.stop()
  })

  it('手机号格式非法时阻止发送并提示', async () => {
    const scope = effectScope()
    const captcha = scope.run(() => useSmsCaptcha())!
    captcha.target.value = '12345'

    const ok = await captcha.send()

    expect(ok).toBe(false)
    expect(sendCaptchaMock).not.toHaveBeenCalled()
    expect(captcha.errorMessage.value).toBe('captcha.phone_invalid')
    scope.stop()
  })

  it('发送失败时暴露后端错误信息', async () => {
    sendCaptchaMock.mockRejectedValueOnce(new Error('短信服务未配置'))
    const scope = effectScope()
    const captcha = scope.run(() => useSmsCaptcha())!
    captcha.target.value = '13800138000'

    const ok = await captcha.send()

    expect(ok).toBe(false)
    expect(captcha.errorMessage.value).toBe('短信服务未配置')
    expect(captcha.captchaId.value).toBe('')
    scope.stop()
  })

  it('手机号变更后清空旧 captchaId 与验证码并停止倒计时', async () => {
    const scope = effectScope()
    const captcha = scope.run(() => useSmsCaptcha())!
    captcha.target.value = '13800138000'
    await captcha.send()
    captcha.code.value = '123456'

    captcha.target.value = '13900139000'
    await nextTick()

    expect(captcha.captchaId.value).toBe('')
    expect(captcha.code.value).toBe('')
    expect(captcha.countdown.value).toBe(0)
    expect(captcha.isValid.value).toBe(false)
    scope.stop()
  })

  it('支持外部传入 v-model refs', () => {
    const scope = effectScope()
    const target = ref('13800138000')
    const code = ref('123456')
    const captchaId = ref('cap-9')
    const captcha = scope.run(() => useSmsCaptcha({ target, code, captchaId }))!

    expect(captcha.isValid.value).toBe(true)
    expect(captcha.target).toBe(target)
    scope.stop()
  })
})
