import { describe, expect, it } from 'vitest'
import { toAppError } from '@/common/errors'
import { isRetryableNativeFetchError, markNetworkError } from '@/services/matrix/network/runtimeFetchErrors'

describe('runtimeFetchErrors.markNetworkError', () => {
  it('原生 TypeError(Failed to fetch) 标记为 network_error 并映射为可重试网络错误', () => {
    const marked = markNetworkError(new TypeError('Failed to fetch')) as Error & {
      details?: { category?: string }
    }
    expect(marked.details?.category).toBe('network_error')
    const app = toAppError(marked)
    expect(app.kind).toBe('retryable')
    expect(app.category).toBe('network')
    expect(app.retryable).toBe(true)
  })

  it.each(['url not allowed on the configured scope', 'invalid URL', 'certificate verify failed'])(
    '配置类错误保持原样（%s），不标记为可重试网络错误',
    (message) => {
      const error = new Error(message)
      const marked = markNetworkError(error) as Error & { details?: { category?: string } }
      expect(marked).toBe(error)
      expect(marked.details?.category).toBeUndefined()
      expect(isRetryableNativeFetchError(error)).toBe(false)
      const app = toAppError(marked)
      expect(app.retryable).toBe(false)
      expect(app.category).not.toBe('network')
    }
  )

  it('已带 category 的错误与归一化的取消错误保持原样', () => {
    const categorized = Object.assign(new Error('boom'), { details: { category: 'timeout' } })
    expect(markNetworkError(categorized)).toBe(categorized)
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    expect((markNetworkError(abort) as { details?: unknown }).details).toBeUndefined()
  })
})
