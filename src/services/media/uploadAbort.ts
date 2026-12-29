/**
 * 上传取消错误工具：统一识别 AbortError / 分片上传的 "Upload aborted"。
 */

/** 构造标准的上传取消错误（name 为 AbortError） */
export function createUploadAbortedError(): Error {
  const error = new Error('Upload aborted')
  error.name = 'AbortError'
  return error
}

/** 判断错误是否由主动取消上传产生 */
export function isUploadAbortedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, message } = error as { name?: unknown; message?: unknown }
  if (name === 'AbortError') return true
  return typeof message === 'string' && message.toLowerCase().includes('aborted')
}
