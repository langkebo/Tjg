import { toAppError } from '@/common/errors'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { useI18nGlobal } from '@/services/i18n'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('OperationFeedback')

/**
 * 写操作统一用户反馈：失败必须让用户看到结果，而不是只写日志。
 * Matrix 错误统一走 `toAppError`（errcode 单一映射），
 * 无法识别的错误回落到调用方提供的兜底文案。
 */
export function useOperationFeedback() {
  const { showFeedback } = useActionFeedback()
  const { t } = useI18nGlobal()

  const reportFailure = (error: unknown, fallbackKey = 'common.error') => {
    logger.error('操作失败:', error)
    const appError = toAppError(error)
    if (appError.i18nKey && appError.i18nKey !== 'error.matrix.unknown') {
      showFeedback(t(appError.i18nKey), 'error')
      return
    }
    showFeedback(t(fallbackKey), 'error')
  }

  return { reportFailure }
}
