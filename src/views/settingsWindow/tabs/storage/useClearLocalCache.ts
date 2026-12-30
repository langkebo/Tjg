import { useDialog } from 'naive-ui'
import { useI18n } from 'vue-i18n'

/** 清理本地缓存：二次确认后执行并反馈结果 */
export const useClearLocalCache = (clearLocalCache: () => Promise<boolean>) => {
  const { t } = useI18n()
  const dialog = useDialog()

  const handleClearLocalCache = (): void => {
    dialog.warning({
      title: t('setting.storage.clear_local_cache_confirm_title'),
      content: t('setting.storage.clear_local_cache_confirm_message'),
      positiveText: t('common.confirm'),
      negativeText: t('common.cancel'),
      onPositiveClick: async () => {
        const cleared = await clearLocalCache()
        if (cleared) {
          dialog.success({ title: t('setting.storage.clear_local_cache_success') })
        } else {
          dialog.error({ title: t('setting.storage.clear_local_cache_failed') })
        }
      }
    })
  }

  return { handleClearLocalCache }
}
