import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { cryptoSDKAdapter } from '@/services/matrix/crypto/CryptoSDKAdapter'
import matrixCryptoService from '@/services/matrix/crypto/MatrixCryptoService'
import { matrixKeyBackupService } from '@/services/matrix/crypto/MatrixKeyBackupService'
import type { MatrixAuthData } from '@/types/matrix-extensions'
import { createLogger } from '@/utils/Logger'
import { buildPasswordAuthData, extractUiaChallenge } from './uiaAuth'

const logger = createLogger('useSecureBackupFlow')

type SecureBackupPhase = 'status' | 'create' | 'restore' | 'success' | 'error'
type SecureBackupStatus = 'active' | 'inactive' | 'incomplete' | 'unknown'

interface CryptoStatus {
  crossSigningReady?: boolean
  keyBackupEnabled?: boolean
  keyBackupVersion?: string | null
}

interface SecureBackupInfoLike {
  recoveryKey?: string
  version?: string
}

/**
 * 跨端安全备份流程 composable
 * - create: 经 CryptoService.createSecureBackup(passphrase) 一步生成恢复密钥并启用
 * - restore: 经 KeyBackupService.importKeys(recoveryKey) 用恢复密钥导入
 * 复用 PC SecureBackupDialog.vue 与移动端 SecuritySettings.vue 流程
 */
export function useSecureBackupFlow() {
  const { t } = useI18n()
  const { showFeedback } = useActionFeedback()

  const phase = ref<SecureBackupPhase>('status')
  const loading = ref(false)
  const recoveryKey = ref<string>('')
  const passphrase = ref<string>('')
  const restoreInput = ref<string>('')
  const cryptoStatus = ref<CryptoStatus>({})
  const errorMessage = ref<string | null>(null)
  const uiaDialogVisible = ref(false)
  const uiaPassword = ref('')
  const uiaSubmitting = ref(false)
  const uiaSession = ref<string | undefined>(undefined)

  const status = computed<SecureBackupStatus>(() => {
    if (cryptoStatus.value.crossSigningReady && cryptoStatus.value.keyBackupEnabled) {
      return 'active'
    }
    if (cryptoStatus.value.keyBackupEnabled === false) {
      return 'inactive'
    }
    if (cryptoStatus.value.keyBackupEnabled) {
      return 'incomplete'
    }
    return 'unknown'
  })

  const isActive = computed(() => status.value === 'active')

  const refreshStatus = async (): Promise<void> => {
    try {
      const result = (await matrixCryptoService?.getCryptoStatus?.()) as CryptoStatus | null
      if (result) {
        cryptoStatus.value = result
      }
    } catch (err) {
      logger.warn('getCryptoStatus failed', err)
    }
  }

  const invokeCreateSecureBackup = async (authData?: MatrixAuthData): Promise<SecureBackupInfoLike | null> => {
    return (await matrixCryptoService?.createSecureBackup?.(
      passphrase.value || '',
      authData
    )) as SecureBackupInfoLike | null
  }

  const createSecureBackup = async (): Promise<boolean> => {
    if (loading.value) return false
    loading.value = true
    phase.value = 'create'
    errorMessage.value = null
    try {
      // CryptoService.createSecureBackup 一步完成:生成恢复密钥 + 启用备份
      const result = await invokeCreateSecureBackup()
      recoveryKey.value = result?.recoveryKey ?? ''
      phase.value = 'success'
      showFeedback(t('mobile_security.secure_backup.create_success'), 'success')
      await refreshStatus()
      return true
    } catch (err) {
      const challenge = extractUiaChallenge(err)
      if (challenge) {
        // 存在旧备份版本时服务端要求 UIA：回到可输入态，由 UIA 弹窗收集账号密码后重试
        uiaSession.value = challenge.session
        uiaPassword.value = ''
        uiaDialogVisible.value = true
        phase.value = 'status'
        return false
      }
      logger.error('createSecureBackup failed', err)
      errorMessage.value = t('mobile_security.secure_backup.create_failed')
      phase.value = 'error'
      showFeedback(errorMessage.value, 'error')
      return false
    } finally {
      loading.value = false
    }
  }

  /** 提交 UIA 密码并带 authData 重试创建安全备份；成功返回 true 并关闭弹窗。 */
  const confirmUia = async (): Promise<boolean> => {
    if (!uiaPassword.value || uiaSubmitting.value) return false
    uiaSubmitting.value = true
    try {
      const result = await invokeCreateSecureBackup(buildPasswordAuthData(uiaPassword.value, uiaSession.value))
      uiaDialogVisible.value = false
      uiaPassword.value = ''
      uiaSession.value = undefined
      recoveryKey.value = result?.recoveryKey ?? ''
      phase.value = 'success'
      showFeedback(t('mobile_security.secure_backup.create_success'), 'success')
      await refreshStatus()
      return true
    } catch (err) {
      const challenge = extractUiaChallenge(err)
      if (challenge?.session) {
        uiaSession.value = challenge.session
      }
      if (!challenge) {
        logger.error('createSecureBackup UIA retry failed', err)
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
  }

  const restoreFromSecureBackup = async (recoveryKeyInput?: string): Promise<boolean> => {
    if (loading.value) return false
    loading.value = true
    phase.value = 'restore'
    errorMessage.value = null
    try {
      const input = recoveryKeyInput ?? restoreInput.value
      if (!input) {
        errorMessage.value = t('mobile_security.secure_backup.enter_recovery_key')
        return false
      }
      // 恢复密钥只在本机使用：写入内存保险箱 → 从 SSSS 解出备份密钥 → 恢复。
      // 绝不把恢复密钥当 room key 上送服务端（历史缺陷：importKeys({ recoveryKey })）。
      await cryptoSDKAdapter.restoreFromBackup(input)
      phase.value = 'success'
      showFeedback(t('mobile_security.secure_backup.restore_success'), 'success')
      await refreshStatus()
      return true
    } catch (err) {
      logger.error('restoreFromSecureBackup failed', err)
      errorMessage.value = t('mobile_security.secure_backup.restore_failed')
      phase.value = 'error'
      showFeedback(errorMessage.value, 'error')
      return false
    } finally {
      loading.value = false
    }
  }

  const deleteSecureBackup = async (): Promise<boolean> => {
    if (loading.value) return false
    loading.value = true
    try {
      const version = cryptoStatus.value.keyBackupVersion
      if (!version) {
        return false
      }
      await matrixKeyBackupService.deleteKeyBackupVersion(version)
      showFeedback(t('mobile_security.secure_backup.delete_success'), 'success')
      await refreshStatus()
      return true
    } catch (err) {
      logger.error('deleteSecureBackup failed', err)
      showFeedback(t('mobile_security.secure_backup.delete_failed'), 'error')
      return false
    } finally {
      loading.value = false
    }
  }

  const reset = (): void => {
    phase.value = 'status'
    recoveryKey.value = ''
    passphrase.value = ''
    restoreInput.value = ''
    errorMessage.value = null
    uiaDialogVisible.value = false
    uiaPassword.value = ''
    uiaSession.value = undefined
  }

  return {
    // state
    phase,
    loading,
    recoveryKey,
    passphrase,
    restoreInput,
    cryptoStatus,
    errorMessage,
    uiaDialogVisible,
    uiaPassword,
    uiaSubmitting,
    // getters
    status,
    isActive,
    // actions
    refreshStatus,
    createSecureBackup,
    restoreFromSecureBackup,
    deleteSecureBackup,
    confirmUia,
    cancelUia,
    reset
  }
}
