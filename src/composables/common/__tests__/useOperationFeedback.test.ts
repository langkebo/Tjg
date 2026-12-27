import { beforeEach, describe, expect, it, vi } from 'vitest'

const showFeedbackMock = vi.fn()

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({ showFeedback: showFeedbackMock })
}))

vi.mock('@/services/i18n', () => ({
  useI18nGlobal: () => ({ t: (key: string) => key })
}))

import { useOperationFeedback } from '../useOperationFeedback'

describe('useOperationFeedback', () => {
  beforeEach(() => {
    showFeedbackMock.mockReset()
  })

  it('权限类错误使用专用文案', () => {
    const forbidden = Object.assign(new Error('forbidden'), { errcode: 'M_FORBIDDEN' })

    useOperationFeedback().reportFailure(forbidden)

    expect(showFeedbackMock).toHaveBeenCalledWith('error.matrix.forbidden', 'error')
  })

  it('无法识别的错误回落到调用方兜底文案', () => {
    useOperationFeedback().reportFailure(new Error('boom'), 'common.load_failed')

    expect(showFeedbackMock).toHaveBeenCalledWith('common.load_failed', 'error')
  })

  it('默认兜底文案为通用操作失败', () => {
    useOperationFeedback().reportFailure(new Error('boom'))

    expect(showFeedbackMock).toHaveBeenCalledWith('common.error', 'error')
  })

  it('不再凭 message 文本判定错误码', () => {
    useOperationFeedback().reportFailure(new Error('M_FORBIDDEN: plain text'))

    expect(showFeedbackMock).toHaveBeenCalledWith('common.error', 'error')
  })
})
