<template>
  <div class="action-item" data-test="cross-signing-restore-action">
    <div class="action-info">
      <Icon icon="mdi:backup-restore" :width="24" />
      <div class="action-text">
        <span class="action-label">{{ t('encryption.cross_signing.restore_action') }}</span>
        <span class="action-desc">{{ t('encryption.cross_signing.restore_available_desc') }}</span>
      </div>
    </div>
    <n-button type="primary" :loading="restoring" data-test="cross-signing-restore-submit" @click="handleRestore">
      {{ t('encryption.cross_signing.restore_action') }}
    </n-button>
  </div>
</template>

<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { NButton } from 'naive-ui'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { useEncryption } from '@/composables/encryption'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('CrossSigningRestore')
const emit = defineEmits<{ restored: [] }>()
const { t } = useI18n()
const { showFeedback } = useActionFeedback()
const encryption = useEncryption()
const restoring = ref(false)

async function handleRestore() {
  restoring.value = true
  try {
    const result = await encryption.restoreCrossSigningFromSecretStorage()
    if (result === 'restored') {
      showFeedback(t('encryption.cross_signing.restore_success'), 'success')
      emit('restored')
    } else {
      showFeedback(t('encryption.cross_signing.restore_failed'), 'error')
    }
  } catch (err) {
    logger.error('Failed to restore cross-signing from secret storage:', err)
    showFeedback(t('encryption.cross_signing.restore_failed'), 'error')
  } finally {
    restoring.value = false
  }
}
</script>

<style scoped lang="scss" src="./CrossSigningDialog.scss"></style>
