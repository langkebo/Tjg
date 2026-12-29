import { showToast } from 'vant'
import { computed } from 'vue'
import { useSettingStore } from '@/stores/domains/settings/setting'

/** 移动端隐私开关（与桌面 PrivacySettingsSection 同源 setting store）。 */
export function useMobilePrivacyToggles(t: (key: string) => string) {
  const settingStore = useSettingStore()
  const showOnlineStatus = computed(() => settingStore.showOnlineStatusEnabled)
  const showTypingStatus = computed(() => settingStore.sendTypingNotificationsEnabled)
  const sendReadReceipts = computed(() => settingStore.sendReadReceiptsEnabled)
  const trustGateStrict = computed(() => settingStore.trustGateStrictEnabled)

  function handleShowOnlineStatusChange(value: boolean) {
    settingStore.setShowOnlineStatusEnabled(value)
    showToast(t('mobile_security.privacy_saved'))
  }

  function handleShowTypingStatusChange(value: boolean) {
    settingStore.setSendTypingNotificationsEnabled(value)
    showToast(t('mobile_security.privacy_saved'))
  }

  function handleSendReadReceiptsChange(value: boolean) {
    settingStore.setSendReadReceiptsEnabled(value)
    showToast(t('mobile_security.privacy_saved'))
  }

  function handleTrustGateStrictChange(value: boolean) {
    settingStore.setTrustGateStrict(value)
    showToast(t('mobile_security.privacy_saved'))
  }

  return {
    showOnlineStatus,
    showTypingStatus,
    sendReadReceipts,
    trustGateStrict,
    handleShowOnlineStatusChange,
    handleShowTypingStatusChange,
    handleSendReadReceiptsChange,
    handleTrustGateStrictChange
  }
}
