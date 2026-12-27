import { isMatrixErrcode } from '@/common/errors'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('MatrixMessageService')

const MESSAGE_SEND_MAX_RETRIES = 3
const MESSAGE_SEND_RETRY_DELAY_MS = 1000
const MESSAGE_SEND_RETRY_BACKOFF = 2
/** 单次发送尝试上限：加密/密钥查询阶段卡死时必须有界返回，避免气泡永久停在发送中 */
const MESSAGE_SEND_ATTEMPT_TIMEOUT_MS = 15000

function isNonRetryableError(error: Error): boolean {
  // SDK 对不支持的加密场景抛 ApiError(errcode=M_UNSUPPORTED)，重试不会改变结果
  if (isMatrixErrcode(error, ['M_UNSUPPORTED', 'M_TOO_LARGE', 'M_FORBIDDEN', 'M_UNRECOGNIZED'])) return true
  // SDK client-send-complete 在「事件被尚未发送完成的其它事件阻塞」时抛 ValidationError（无 errcode）
  return error.name === 'ValidationError'
}

function withAttemptTimeout<T>(promise: Promise<T>, operationName: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${operationName} timed out after ${MESSAGE_SEND_ATTEMPT_TIMEOUT_MS}ms`))
    }, MESSAGE_SEND_ATTEMPT_TIMEOUT_MS)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/** 带退避重试与单次超时的消息发送执行器（不可重试错误直接抛出）。 */
export async function sendWithRetry<T>(sendFn: () => Promise<T>, operationName: string): Promise<T> {
  let lastError: Error | null = null
  let delay = MESSAGE_SEND_RETRY_DELAY_MS

  for (let attempt = 1; attempt <= MESSAGE_SEND_MAX_RETRIES; attempt++) {
    try {
      return await withAttemptTimeout(Promise.resolve().then(sendFn), operationName)
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      if (isNonRetryableError(lastError)) {
        logger.error(`[MatrixMessage] ${operationName} failed (non-retryable): ${lastError.message}`)
        throw lastError
      }
      if (attempt < MESSAGE_SEND_MAX_RETRIES) {
        logger.error(
          `[MatrixMessage] ${operationName} failed (attempt ${attempt}/${MESSAGE_SEND_MAX_RETRIES}): ${lastError.message}, retrying in ${delay}ms...`
        )
        await new Promise((resolve) => setTimeout(resolve, delay))
        delay *= MESSAGE_SEND_RETRY_BACKOFF
      } else {
        logger.error(
          `[MatrixMessage] ${operationName} failed after ${MESSAGE_SEND_MAX_RETRIES} attempts: ${lastError.message}`
        )
      }
    }
  }
  throw lastError
}
