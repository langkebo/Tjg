<template>
  <van-dialog
    v-model:show="visible"
    :title="dialogTitle"
    :show-cancel-button="false"
    :show-confirm-button="false"
    :close-on-click-overlay="!loading"
    @closed="handleClosed">
    <div class="px-4 py-4">
      <!-- SUCCESS -->
      <div v-if="step === 'success'" class="flex flex-col items-center gap-3 py-4" data-test="success">
        <van-icon name="success" size="48" :color="successColor" />
        <span>{{ successMessage }}</span>
        <van-button block @click="visible = false">{{ t('common.done') }}</van-button>
      </div>

      <!-- ERROR -->
      <div v-else-if="step === 'error'" class="flex flex-col items-center gap-3 py-4" data-test="error">
        <van-icon name="warning" size="48" :color="dangerColor" />
        <span class="text-center">{{ errorMessage || t('encryption.backup.failed_desc') }}</span>
        <van-button block @click="visible = false">{{ t('common.close') }}</van-button>
      </div>

      <!-- SETUP: intro/create - passphrase input -->
      <div
        v-else-if="isSetup && (step === 'intro' || step === 'create')"
        class="flex flex-col gap-3"
        data-test="setup-passphrase">
        <van-field
          v-model="passphraseInput"
          type="password"
          :label="t('encryption.security_key.passphrase_input_label')"
          :placeholder="t('encryption.security_key.passphrase_input_placeholder')" />
        <van-button block type="primary" :loading="loading" @click="handleGenerate">
          {{ t('encryption.security_key.start_setup') }}
        </van-button>
      </div>

      <!-- SETUP: showKey - backup created, key managed by device encryption system -->
      <div v-else-if="isSetup && step === 'showKey'" class="flex flex-col gap-3" data-test="setup-showkey">
        <van-notice-bar type="success" :text="t('encryption.keyBackup.setupComplete')" />
        <van-notice-bar type="warning" :text="t('encryption.backup.recovery_key_desc')" />
        <div
          v-if="recoveryKey"
          data-testid="key-backup-recovery-key"
          class="rounded-lg border border-[var(--tjg-border-default)] bg-[var(--tjg-surface-list-hover)] px-3 py-2 text-center text-13px font-mono break-all select-all">
          {{ recoveryKey }}
        </div>
        <van-button block type="primary" :loading="loading" @click="handleConfirmKeySaved">
          {{ t('encryption.backup.key_saved_confirm') }}
        </van-button>
      </div>

      <!-- RESTORE: recovery key / passphrase input -->
      <div
        v-else-if="!isSetup && (step === 'intro' || step === 'restore')"
        class="flex flex-col gap-3"
        data-test="restore-input">
        <van-tabs v-model:active="restoreTab" shrink>
          <van-tab :title="t('encryption.backup_restore_dialog.tab_recovery_key')" name="recoveryKey">
            <div class="flex flex-col gap-3 pt-3">
              <van-field
                v-model="recoveryKeyInput"
                type="textarea"
                rows="3"
                :label="t('encryption.backup.enter_key')"
                :placeholder="t('encryption.backup.key_placeholder')" />
              <van-button
                block
                type="primary"
                :loading="loading"
                data-test="restore-recovery-key-submit"
                @click="handleRestore">
                {{ t('encryption.backup.confirm_restore') }}
              </van-button>
            </div>
          </van-tab>
          <van-tab :title="t('encryption.backup_restore_dialog.tab_passphrase')" name="passphrase">
            <div class="flex flex-col gap-3 pt-3">
              <van-field
                v-model="passphraseRestoreInput"
                type="password"
                :label="t('encryption.backup_restore_dialog.passphrase_label')"
                :placeholder="t('encryption.backup_restore_dialog.passphrase_placeholder')" />
              <van-button
                block
                type="primary"
                :loading="loading"
                data-test="restore-passphrase-submit"
                @click="handleRestoreWithPassphrase">
                {{ t('encryption.backup.confirm_restore') }}
              </van-button>
            </div>
          </van-tab>
        </van-tabs>
      </div>
    </div>
  </van-dialog>
  <MobileUiaPasswordDialog
    v-model:show="uiaDialogVisible"
    v-model:password="uiaPassword"
    @submit="handleUiaSubmit"
    @cancel="cancelUia" />
</template>

<script setup lang="ts">
import { showToast } from 'vant'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useKeyBackupFlow } from '@/composables/encryption/useKeyBackupFlow'
import MobileUiaPasswordDialog from './MobileUiaPasswordDialog.vue'

const { t } = useI18n()

const props = defineProps<{
  modelValue: boolean
  mode: 'setup' | 'restore'
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  (e: 'complete'): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (v) => emit('update:modelValue', v)
})

const passphraseInput = ref('')
const recoveryKeyInput = ref('')
const restoreTab = ref<'recoveryKey' | 'passphrase'>('recoveryKey')
const passphraseRestoreInput = ref('')

const {
  step,
  loading,
  errorMessage,
  recoveryKey,
  passphrase,
  isFinished,
  uiaDialogVisible,
  uiaPassword,
  createBackup,
  confirmKeySaved,
  importFromRecoveryKey,
  importFromPassphrase,
  confirmUia,
  cancelUia,
  reset
} = useKeyBackupFlow({ mode: props.mode })

const successColor = 'var(--tjg-color-success-500)'
const dangerColor = 'var(--tjg-color-danger-500)'

const isSetup = computed(() => props.mode === 'setup')

const dialogTitle = computed(() => {
  if (props.mode === 'setup') return t('encryption.keyBackup.setupTitle')
  return t('encryption.keyBackup.restoreTitle')
})

const successMessage = computed(() => {
  if (props.mode === 'setup') return t('encryption.keyBackup.setupComplete')
  return t('encryption.keyBackup.restoreComplete')
})

// When dialog opens, reset finished state
watch(visible, (newVal) => {
  if (newVal) {
    if (isFinished.value) {
      reset()
    }
  }
})

async function handleGenerate() {
  passphrase.value = passphraseInput.value
  await createBackup()
}

async function handleUiaSubmit() {
  if (!uiaPassword.value) return void showToast(t('setting.sessions.password_empty'))
  if (!(await confirmUia())) showToast(t('setting.sessions.password_incorrect'))
}

async function handleConfirmKeySaved() {
  await confirmKeySaved()
  if (step.value === 'success') {
    emit('complete')
  }
}

async function handleRestore() {
  const input = recoveryKeyInput.value.trim()
  if (!input) {
    showToast(t('setting.encryption.recovery_key_required'))
    return
  }
  await importFromRecoveryKey(input)
  if (step.value === 'success') {
    emit('complete')
  }
}

async function handleRestoreWithPassphrase() {
  const input = passphraseRestoreInput.value
  if (!input) {
    showToast(t('encryption.backup_restore_dialog.passphrase_required'))
    return
  }
  await importFromPassphrase(input)
  if (step.value === 'success') {
    passphraseRestoreInput.value = ''
    emit('complete')
  }
}

function handleClosed() {
  if (!isFinished.value) {
    reset()
  }
}
</script>
