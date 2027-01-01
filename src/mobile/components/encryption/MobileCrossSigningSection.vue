<template>
  <van-cell-group :title="t('setting.encryption.cross_signing_section')" inset>
    <van-cell :title="t('setting.encryption.cross_signing_status')">
      <template #right-icon>
        <van-tag :type="tagType" size="medium">{{ tagLabel }}</van-tag>
      </template>
    </van-cell>
    <!-- O-6 / restore-available：私钥丢失需重置；4S 有私钥则引导恢复而不是直接重置 -->
    <van-cell v-if="keysLost || restoreAvailable" :title="entryTitle" :label="entryDesc" is-link @click="handleEntry" />
    <van-cell
      v-else-if="!configured"
      :title="t('setting.encryption.cross_signing_setup')"
      :label="t('setting.encryption.cross_signing_not_setup_desc')"
      is-link
      @click="emit('setup')" />
    <van-cell
      v-else-if="keysLocalOnly"
      :title="t('setting.encryption.cross_signing_store_action')"
      :label="t('setting.encryption.cross_signing_local_only_hint')"
      is-link
      @click="handleStoreKeys" />
  </van-cell-group>
</template>

<script setup lang="ts">
import { showToast } from 'vant'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useEncryptionOverview } from '@/composables/encryption/useEncryptionOverview'
import { cryptoSDKAdapter } from '@/services/matrix/crypto/CryptoSDKAdapter'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('MobileCrossSigningSection')
const emit = defineEmits<{ setup: []; restore: []; completed: [] }>()
const { t } = useI18n()
const { securityKeyEstablished, crossSigningKeysLost, crossSigningRestoreAvailable, crossSigningKeysLocalOnly } =
  useEncryptionOverview()
const configured = securityKeyEstablished
const keysLost = computed(() => crossSigningKeysLost.value === true)
const restoreAvailable = computed(() => crossSigningRestoreAvailable.value === true)
const keysLocalOnly = computed(() => crossSigningKeysLocalOnly.value === true)

const tagType = computed(() => {
  if (keysLost.value) return 'danger'
  if (restoreAvailable.value) return 'warning'
  return configured.value ? 'success' : 'warning'
})
const tagLabel = computed(() => {
  if (keysLost.value) return t('setting.encryption.cross_signing_keys_lost_tag')
  if (restoreAvailable.value) return t('setting.encryption.cross_signing_restore_action')
  return configured.value
    ? t('setting.encryption.cross_signing_configured')
    : t('setting.encryption.cross_signing_not_setup')
})
const entryTitle = computed(() =>
  keysLost.value
    ? t('setting.encryption.cross_signing_reset_action')
    : t('setting.encryption.cross_signing_restore_action')
)
const entryDesc = computed(() =>
  keysLost.value
    ? t('setting.encryption.cross_signing_keys_lost_desc')
    : t('setting.encryption.cross_signing_restore_available_desc')
)

function handleEntry() {
  if (restoreAvailable.value) emit('restore')
  else emit('setup')
}

async function handleStoreKeys() {
  try {
    const result = await cryptoSDKAdapter.storeCrossSigningKeysInSecretStorage()
    const ok = result === 'stored' || result === 'already-stored'
    showToast(
      ok ? t('setting.encryption.cross_signing_storage_ok') : t('setting.encryption.cross_signing_store_failed')
    )
    if (ok) emit('completed')
  } catch (err) {
    logger.error('storeCrossSigningKeysInSecretStorage failed:', err)
    showToast(t('setting.encryption.cross_signing_store_failed'))
  }
}
</script>
