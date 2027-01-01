/**
 * 将底层异常转换为可安全展示给用户的提示文案。
 *
 * 底层 SDK / 网络 / UIA 错误可能带有 URL、JSON、errcode、堆栈或账号标识，
 * 直接拼进 toast / alert 会泄露内部信息。这里只放行纯中文业务提示，
 * 其他一律回落到调用方提供的已翻译兜底文案；完整错误仅记录到日志。
 */

const SENSITIVE_PATTERN =
  /(https?:\/\/|wss?:\/\/|[\w.+-]+@[\w.-]+|[{}<>]|\[|\]|errcode|M_[A-Z_]+|TypeError|Error:|at\s+\S+\s*\(|fetch|stack|authorization|cookie)/i

const SAFE_TEXT_PATTERN = /^[\u4e00-\u9fa5][\u4e00-\u9fa5，。！？：；、（）\sA-Za-z0-9_-]*$/

const MAX_SAFE_LENGTH = 120

export function toSafeUiErrorMessage(err: unknown, fallback: string, passwordMessage?: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const message = raw.trim()
  if (!message) return fallback
  if (/Invalid password/i.test(message)) return passwordMessage ?? fallback
  if (message.length > MAX_SAFE_LENGTH) return fallback
  if (SENSITIVE_PATTERN.test(message)) return fallback
  if (!/[\u4e00-\u9fa5]/.test(message)) return fallback
  return SAFE_TEXT_PATTERN.test(message) ? message : fallback
}
