import { computed, ref } from 'vue'
import { useRefreshOnReactivate } from '@/mobile/composables/useRefreshOnReactivate'
import type { KeyBackupTrustStatus } from '@/services/matrix/crypto/keyBackupTypes'
import { matrixAccountService } from '@/services/matrix/user/MatrixAccountService'
import type { Logger } from '@/utils/Logger'

interface MobileSecurityDetailsOptions {
  t: (key: string) => string
  logger: Logger
  refreshEncryptionStatus: () => Promise<void>
  crossSigningEnabled: { value: boolean }
  keyBackupEnabled: { value: boolean }
  backupTrust: { value: KeyBackupTrustStatus }
}

/** 移动端安全设置页的设备/忽略用户计数与加密状态文案。 */
export function useMobileSecurityDetails(options: MobileSecurityDetailsOptions) {
  const { t, logger, refreshEncryptionStatus, crossSigningEnabled, keyBackupEnabled, backupTrust } = options
  const deviceCount = ref('0')
  const ignoredUsersCount = ref('0')

  const crossSigningStatus = computed(() =>
    crossSigningEnabled.value ? t('mobile_security.cross_signing_enabled') : t('mobile_security.cross_signing_disabled')
  )

  const keyBackupStatus = computed(() => {
    if (!keyBackupEnabled.value) return t('mobile_security.key_backup_disabled')
    if (backupTrust.value.level === 'degraded') return t('mobile_security.key_backup_degraded')
    return t('mobile_security.key_backup_enabled')
  })

  async function loadSecurityInfo() {
    try {
      const devices = await matrixAccountService.getDevices()
      deviceCount.value = devices.length.toString()

      const ignoredUsers = await matrixAccountService.getIgnoredUsers()
      ignoredUsersCount.value = ignoredUsers.length.toString()
    } catch (error) {
      logger.error('Failed to load security details', error)
    }

    // 加密/备份状态统一由 useSecuritySettings 汇总（内部 Promise.allSettled，单项失败不影响其余项）
    await refreshEncryptionStatus()
  }

  function onSecureBackupComplete() {
    void loadSecurityInfo()
  }

  // 首次挂载加载；切 Tab 回来（keep-alive activate）时刷新计数。
  useRefreshOnReactivate(loadSecurityInfo)

  return {
    deviceCount,
    ignoredUsersCount,
    crossSigningStatus,
    keyBackupStatus,
    loadSecurityInfo,
    onSecureBackupComplete
  }
}
