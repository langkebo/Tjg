import { showConfirmDialog, showLoadingToast, showToast } from 'vant'
import { ref } from 'vue'
import type { Logger } from '@/utils/Logger'

type ExportResult = { ok: true } | { ok: false; reason: string }
type ImportResult = { ok: true; imported: number } | { ok: false; reason: string }

interface UseMobileKeyTransferOptions {
  t: (key: string, named?: Record<string, string>) => string
  logger: Logger
  exportRecoveryKeys: (fileName: string) => Promise<ExportResult>
  importRecoveryKeys: (file: File) => Promise<ImportResult>
}

/** 移动端密钥导出/导入交互（与桌面端共用 useSecuritySettings 的底层能力）。 */
export function useMobileKeyTransfer(options: UseMobileKeyTransferOptions) {
  const { t, logger, exportRecoveryKeys, importRecoveryKeys } = options
  const importInputRef = ref<HTMLInputElement | null>(null)

  function triggerImportKeys() {
    importInputRef.value?.click()
  }

  async function handleExportKeys() {
    try {
      await showConfirmDialog({
        title: t('mobile_security.export_keys_confirm.title'),
        message: t('mobile_security.export_keys_confirm.message'),
        confirmButtonText: t('mobile_security.export_keys_confirm.confirm'),
        cancelButtonText: t('mobile_security.export_keys_confirm.cancel')
      })

      showLoadingToast({
        message: t('mobile_security.exporting_keys'),
        forbidClick: true
      })

      // 导出与前置判定与桌面端共用 useSecuritySettings → useKeyExport，只有文件名保留移动端格式
      const result = await exportRecoveryKeys(`tjg-keys-${new Date().toISOString().slice(0, 10)}.json`)
      if (result.ok) {
        showToast({
          type: 'success',
          message: t('mobile_security.export_keys_success')
        })
      } else {
        showToast({
          type: 'fail',
          message:
            result.reason === 'encryption-disabled'
              ? t('setting.security.enable_encryption_first')
              : t('mobile_security.export_keys_empty')
        })
      }
    } catch (error) {
      if (error !== 'cancel') {
        logger.error('Failed to export keys', error)
        showToast({
          type: 'fail',
          message: t('mobile_security.export_keys_failed')
        })
      }
    }
  }

  async function handleImportKeysChange(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    const result = await importRecoveryKeys(file)
    if (result.ok) {
      showToast({
        type: 'success',
        message: t('mobile_security.keys_imported', { count: String(result.imported) })
      })
    } else if (result.reason === 'disabled') {
      showToast({ type: 'fail', message: t('setting.security.enable_encryption_first') })
    } else if (result.reason === 'empty') {
      showToast({ type: 'fail', message: t('mobile_security.import_keys_empty') })
    } else {
      showToast({ type: 'fail', message: t('mobile_security.import_keys_failed') })
    }
  }

  return { importInputRef, triggerImportKeys, handleExportKeys, handleImportKeysChange }
}
