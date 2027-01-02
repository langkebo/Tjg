import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { toSafeUiErrorMessage } from '@/composables/encryption/uiErrorMessage'
import { cryptoSDKAdapter } from '@/services/matrix/crypto/CryptoSDKAdapter'
import matrixCryptoService from '@/services/matrix/crypto/MatrixCryptoService'
import type { BackupVersionInfo, ImportResult } from '@/services/matrix/crypto/MatrixKeyBackupService'
import { matrixKeyBackupService } from '@/services/matrix/crypto/MatrixKeyBackupService'
import type { MatrixAuthData } from '@/types/matrix-extensions'
import { createLogger } from '@/utils/Logger'
import { buildPasswordAuthData, extractUiaChallenge } from './uiaAuth'

const logger = createLogger('useKeyBackupFlow')

type KeyBackupStep = 'intro' | 'create' | 'showKey' | 'restore' | 'success' | 'error'
type KeyBackupMode = 'setup' | 'restore'

interface BackupInfoLike {
  version?: string
  algorithm?: string
  count?: number
  etag?: string
}

interface UseKeyBackupFlowOptions {
  mode?: KeyBackupMode
}

/**
 * 跨端密钥备份流程 composable
 * - setup: 经 CryptoService.setupKeyBackup(passphrase) 启用备份
 * - restore: 经 KeyBackupService.restoreKeyBackup(version) 按 version 恢复
 * 复用 PC KeyBackupSetupDialog/KeyBackupRestoreDialog 与移动端 EncryptionSettings 流程
 */
export function useKeyBackupFlow(options: UseKeyBackupFlowOptions = {}) {
  const { t } = useI18n()
  const { showFeedback } = useActionFeedback()

  const mode = ref<KeyBackupMode>(options.mode ?? 'setup')
  const step = ref<KeyBackupStep>('intro')
  const loading = ref(false)
  const recoveryKey = ref<string>('')
  const passphrase = ref<string>('')
  const verifyInput = ref<string>('')
  const currentVersion = ref<string>('')
  const backupInfo = ref<BackupInfoLike | null>(null)
  const backupVersions = ref<BackupVersionInfo[]>([])
  const lastImportResult = ref<ImportResult | null>(null)
  const errorMessage = ref<string | null>(null)
  // 创建/删除备份版本共用同一组 UIA 密码弹窗状态
  const uiaDialogVisible = ref(false)
  const uiaPassword = ref('')
  const uiaSubmitting = ref(false)
  const uiaAction = ref<'create' | 'delete' | null>(null)
  const uiaSession = ref<string | undefined>(undefined)
  const pendingDeleteVersion = ref<string | null>(null)

  const hasBackup = computed(() => !!backupInfo.value?.version)
  const isFinished = computed(() => step.value === 'success' || step.value === 'error')

  const refreshStatus = async (): Promise<void> => {
    try {
      const info = (await matrixKeyBackupService.checkKeyBackup()) as BackupInfoLike | null
      backupInfo.value = info
      currentVersion.value = info?.version ?? ''
    } catch (err) {
      logger.warn('checkKeyBackup failed', err)
    }
  }

  const invokeCreateBackup = async (authData?: MatrixAuthData) => {
    return matrixCryptoService?.createSecureBackup?.(passphrase.value || '', authData)
  }

  const createBackup = async (): Promise<boolean> => {
    if (loading.value) return false
    loading.value = true
    step.value = 'create'
    errorMessage.value = null
    try {
      // createSecureBackup 返回客户端派生的恢复密钥，必须展示给用户用于换设备恢复
      const result = await invokeCreateBackup()
      recoveryKey.value = result?.recoveryKey ?? ''
      // 创建成功后获取最新 version
      await refreshStatus()
      step.value = 'showKey'
      return true
    } catch (err) {
      const challenge = extractUiaChallenge(err)
      if (challenge) {
        // 存在旧备份版本时服务端要求 UIA，保留当前步骤并由密码弹窗收集认证后重试
        uiaAction.value = 'create'
        uiaSession.value = challenge.session
        uiaPassword.value = ''
        uiaDialogVisible.value = true
        return false
      }
      logger.error('createBackup failed', err)
      errorMessage.value = t('encryption.backup.failed')
      step.value = 'error'
      showFeedback(errorMessage.value, 'error')
      return false
    } finally {
      loading.value = false
    }
  }

  const confirmKeySaved = async (): Promise<boolean> => {
    if (!hasBackup.value) {
      return false
    }
    // 后端不支持校验备份接口，用户确认已保存恢复密钥后直接完成
    step.value = 'success'
    showFeedback(t('encryption.backup.create_success'), 'success')
    await refreshStatus()
    return true
  }

  const restoreFromBackup = async (version?: string): Promise<boolean> => {
    const targetVersion = version ?? currentVersion.value
    if (!targetVersion) {
      errorMessage.value = t('encryption.backup.failed')
      showFeedback(errorMessage.value, 'error')
      return false
    }
    if (loading.value) return false
    loading.value = true
    step.value = 'restore'
    errorMessage.value = null
    try {
      const result = await matrixKeyBackupService.restoreKeyBackup(targetVersion)
      lastImportResult.value = result as typeof result & ImportResult
      step.value = 'success'
      const imported = (result as { imported?: number })?.imported ?? 0
      const total = (result as { total?: number })?.total ?? 0
      showFeedback(t('encryption.backup.restore_success', { imported, total }), 'success')
      return true
    } catch (err) {
      logger.error('restoreFromBackup failed', err)
      errorMessage.value = t('encryption.backup.failed')
      step.value = 'error'
      showFeedback(errorMessage.value, 'error')
      return false
    } finally {
      loading.value = false
    }
  }

  const importFromRecoveryKey = async (recoveryKeyInput: string): Promise<boolean> => {
    if (loading.value) return false
    loading.value = true
    step.value = 'restore'
    errorMessage.value = null
    try {
      // 恢复密钥只在本机使用（换设备场景）：写内存保险箱 → 从 SSSS 取备份密钥 → 恢复。
      // 历史缺陷：把恢复密钥当 room key 传给 importKeys，最终明文进入 POST /room_keys/import。
      const restResult = await cryptoSDKAdapter.restoreFromBackup(recoveryKeyInput)
      lastImportResult.value = { count: restResult.imported, failed: 0, total: restResult.total }
      step.value = 'success'
      showFeedback(
        t('encryption.backup.restore_success', { imported: restResult.imported, total: restResult.total }),
        'success'
      )
      return true
    } catch (err) {
      logger.error('importFromRecoveryKey failed', err)
      errorMessage.value = t('encryption.backup.failed')
      step.value = 'error'
      showFeedback(errorMessage.value, 'error')
      return false
    } finally {
      loading.value = false
    }
  }

  const importFromPassphrase = async (passphraseInput: string): Promise<boolean> => {
    if (loading.value) return false
    loading.value = true
    step.value = 'restore'
    errorMessage.value = null
    try {
      const result = await cryptoSDKAdapter.restoreFromBackupWithPassphrase(passphraseInput)
      lastImportResult.value = { count: result.imported, failed: 0, total: result.total }
      step.value = 'success'
      showFeedback(
        t('encryption.backup.restore_success', { imported: result.imported, total: result.total }),
        'success'
      )
      return true
    } catch (err) {
      logger.error('importFromPassphrase failed', err)
      const message = toSafeUiErrorMessage(err, t('encryption.backup.failed'))

      errorMessage.value = message
      step.value = 'error'
      showFeedback(message, 'error')
      return false
    } finally {
      loading.value = false
    }
  }

  // 删除备份版本可能触发 UIA：成功后刷新状态并提示，需要认证时由 UI 渲染密码弹窗
  const deleteBackupVersion = async (version: string): Promise<boolean> => {
    if (loading.value) return false
    loading.value = true
    try {
      try {
        await matrixKeyBackupService.deleteKeyBackupVersion(version)
        showFeedback(t('encryption.backup.versions.delete_success'), 'success')
        await refreshStatus()
        return true
      } catch (error) {
        const challenge = extractUiaChallenge(error)
        if (challenge) {
          pendingDeleteVersion.value = version
          uiaAction.value = 'delete'
          uiaSession.value = challenge.session
          uiaPassword.value = ''
          uiaDialogVisible.value = true
          return false
        }
        logger.error('deleteBackupVersion failed', error)
        showFeedback(t('encryption.backup.versions.delete_failed'), 'error')
        return false
      }
    } finally {
      loading.value = false
    }
  }

  /** 提交 UIA 密码并按挂起动作（创建/删除）重试；成功返回 true 并关闭弹窗。 */
  const confirmUia = async (): Promise<boolean> => {
    if (!uiaPassword.value || uiaSubmitting.value) return false
    uiaSubmitting.value = true
    try {
      const authData = buildPasswordAuthData(uiaPassword.value, uiaSession.value)
      if (uiaAction.value === 'create') {
        const result = await invokeCreateBackup(authData)
        recoveryKey.value = result?.recoveryKey ?? ''
        uiaDialogVisible.value = false
        uiaPassword.value = ''
        uiaSession.value = undefined
        uiaAction.value = null
        await refreshStatus()
        step.value = 'showKey'
        return true
      }
      const version = pendingDeleteVersion.value
      if (!version) return false
      await matrixKeyBackupService.deleteKeyBackupVersion(version, authData)
      uiaDialogVisible.value = false
      uiaPassword.value = ''
      uiaSession.value = undefined
      uiaAction.value = null
      pendingDeleteVersion.value = null
      showFeedback(t('encryption.backup.versions.delete_success'), 'success')
      await refreshStatus()
      return true
    } catch (error) {
      const challenge = extractUiaChallenge(error)
      if (challenge?.session) {
        uiaSession.value = challenge.session
      }
      if (!challenge) {
        logger.error('confirmUia failed', error)
      }
      return false
    } finally {
      uiaSubmitting.value = false
    }
  }

  const cancelUia = (): void => {
    uiaDialogVisible.value = false
    uiaPassword.value = ''
    uiaSession.value = undefined
    uiaAction.value = null
    pendingDeleteVersion.value = null
  }

  const reset = (): void => {
    step.value = 'intro'
    recoveryKey.value = ''
    passphrase.value = ''
    verifyInput.value = ''
    errorMessage.value = null
    uiaDialogVisible.value = false
    uiaPassword.value = ''
    uiaSession.value = undefined
    uiaAction.value = null
    pendingDeleteVersion.value = null
  }

  return {
    // state
    mode,
    step,
    loading,
    recoveryKey,
    passphrase,
    verifyInput,
    currentVersion,
    backupInfo,
    backupVersions,
    lastImportResult,
    errorMessage,
    // getters
    hasBackup,
    isFinished,
    // actions
    refreshStatus,
    createBackup,
    confirmKeySaved,
    restoreFromBackup,
    importFromRecoveryKey,
    importFromPassphrase,
    deleteBackupVersion,
    uiaDialogVisible,
    uiaPassword,
    uiaSubmitting,
    confirmUia,
    cancelUia,
    reset
  }
}
