import { isValidSmsCode, isValidSmsPhone } from '@/composables/auth/useSmsCaptcha'
import {
  validateAlphaNumeric,
  validatePasswordMinLength,
  validateSpecialChar,
  validateUsername
} from '@/utils/Validate'

/** 邮箱格式校验（移动端注册第二步）。 */
export function isValidRegisterEmail(email: string): boolean {
  const trimmed = email.trim()
  if (!trimmed) return false
  return /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(trimmed)
}

/** 昵称合法性校验。 */
export function isValidRegisterNickname(nickName: string): boolean {
  return validateUsername(nickName)
}

/** 密码复杂度校验（长度 + 字母数字 + 特殊字符）。 */
export function isValidRegisterPassword(password: string): boolean {
  return validatePasswordMinLength(password) && validateAlphaNumeric(password) && validateSpecialChar(password)
}

/** 短信验证码注册三项：手机号格式、验证码格式、captcha_id 非空。 */
export function isValidRegisterSmsCaptcha(smsTarget: string, smsCode: string, smsCaptchaId: string): boolean {
  return isValidSmsPhone(smsTarget) && isValidSmsCode(smsCode) && !!smsCaptchaId.trim()
}

interface Step1ValidationInput {
  nickName: string
  password: string
  confirmPassword: string
  registerProtocol: boolean
  smsCaptchaEnabled: boolean
  smsTarget: string
  smsCode: string
  smsCaptchaId: string
}

/** 注册第一步是否可提交（声明短信验证码阶段时附加验证码校验）。 */
export function isValidRegisterStep1(input: Step1ValidationInput): boolean {
  const baseValid =
    input.nickName &&
    isValidRegisterNickname(input.nickName) &&
    isValidRegisterPassword(input.password) &&
    input.confirmPassword === input.password &&
    input.registerProtocol
  if (!input.smsCaptchaEnabled) return !!baseValid
  return !!baseValid && isValidRegisterSmsCaptcha(input.smsTarget, input.smsCode, input.smsCaptchaId)
}

interface Step2ValidationInput {
  email: string
  code: string
  emailSessionId: string
  emailClientSecret: string
}

/**
 * 第二步必须同时具备「邮箱格式合法 + 已填验证码 + 已拿到邮箱会话」。
 * 只用验证码判断会绕过邮箱身份校验：空 session 时直接注册成功。
 */
export function isValidRegisterStep2(input: Step2ValidationInput): boolean {
  return isValidRegisterEmail(input.email) && !!input.code.trim() && !!input.emailSessionId && !!input.emailClientSecret
}
