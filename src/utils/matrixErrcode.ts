import { extractErrorErrcode } from '@/common/errors'

/**
 * 从 SDK 抛出的错误中提取 Matrix errcode。
 *
 * 统一委托给 `extractErrorErrcode`（errcode / errorCode / data.errcode 及 message 内嵌 JSON），
 * 并保留历史 `code` 字段兜底。
 */
export function readErrcode(err: unknown): string | null {
  const errcode = extractErrorErrcode(err)
  if (errcode) return errcode
  if (typeof err === 'object' && err !== null) {
    const { code } = err as { code?: unknown }
    if (typeof code === 'string') return code
  }
  return null
}
