/** F-13：持久化时需脱敏的 payload 字段名（按 OperationType 配置）；脱敏需递归进行，恢复后这些操作标记为不可 replay。 */
export const SENSITIVE_PAYLOAD_FIELDS: Readonly<Partial<Record<string, string[]>>> = {
  message: ['text', 'body']
}

/** 脱敏占位符 */
const REDACTED = '[redacted]'

/** 判断排队操作 payload 是否携带阅后即焚标记；标记可能在 payload 顶层，也可能在 content 内层。 */
export function isBurnOperation(payload: Record<string, unknown>): boolean {
  return containsBurnFlag(payload)
}

function containsBurnFlag(value: unknown, depth = 0): boolean {
  if (depth > 6 || typeof value !== 'object' || value === null) return false
  if (Array.isArray(value)) return value.some((item) => containsBurnFlag(item, depth + 1))
  const record = value as Record<string, unknown>
  if (record.burnAfterRead === true || record['m.burn_after_read'] != null) return true
  return Object.values(record).some((child) => containsBurnFlag(child, depth + 1))
}

/** 递归按字段名脱敏 payload 片段（sensitiveFields 为当前 operation 需脱敏的字段名）。 */
export function redactDeep(value: unknown, sensitiveFields: readonly string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, sensitiveFields))
  }
  if (typeof value !== 'object' || value === null) {
    return value
  }

  const result: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    result[key] = sensitiveFields.includes(key) ? REDACTED : redactDeep(child, sensitiveFields)
  }
  return result
}

/**
 * 判断 payload 中是否已存在脱敏标记（任意层级）。
 *
 * 与 redactDeep 使用同一套字段名，保证"写了脱敏"与"识别脱敏"口径一致——
 * 否则嵌套脱敏后的操作会在 restore 时被误判为可 replay。
 */
export function hasRedactedField(value: unknown, sensitiveFields: readonly string[]): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasRedactedField(item, sensitiveFields))
  }
  if (typeof value !== 'object' || value === null) {
    return false
  }
  return Object.entries(value as Record<string, unknown>).some(([key, child]) =>
    sensitiveFields.includes(key) ? child === REDACTED : hasRedactedField(child, sensitiveFields)
  )
}
