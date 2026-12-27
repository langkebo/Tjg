/**
 * Matrix 错误日志格式化工具。
 *
 * 错误分类/映射的唯一入口是 `toAppError()`（`@/common/errors`）与
 * `errorCodeMaps.ts`；本文件只保留面向日志的字符串格式化，避免双轨实现。
 */
export function formatMatrixError(err: unknown): string {
  if (!err) return 'unknown error'
  if (typeof err === 'string') return err
  if (err instanceof Error) {
    const errObj = err as Error & { errcode?: string; errorCode?: string; data?: { error?: string } }
    const errcode = errObj.errcode || errObj.errorCode
    if (errcode) {
      const detail = errObj.data?.error ?? errObj.message
      return detail ? `${errcode}: ${detail}` : errcode
    }
    return err.message
  }
  if (typeof err === 'object') {
    const obj = err as { errcode?: string; errorCode?: string; error?: string; message?: string }
    const errcode = obj.errcode || obj.errorCode
    if (errcode) return obj.error ? `${errcode}: ${obj.error}` : errcode
    if (obj.message) return obj.message
    if (obj.error) return obj.error
  }
  return String(err)
}
