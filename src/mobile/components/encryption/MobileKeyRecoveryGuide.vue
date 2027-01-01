<template>
  <div class="key-recovery-guide" role="status" data-test="key-recovery-guide">
    <div class="key-recovery-guide__head">
      <svg class="key-recovery-guide__icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="8" cy="16" r="4" stroke="currentColor" stroke-width="1.5" />
        <path
          d="M11 13 20 4m-3.5 1.5L19 8m-3.2.2 2.2 2.2"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round" />
      </svg>
      <p class="key-recovery-guide__title">{{ t('chat.key_recovery_guide.title') }}</p>
      <button
        type="button"
        class="key-recovery-guide__close"
        data-test="key-recovery-dismiss"
        :aria-label="t('chat.key_recovery_guide.dismiss')"
        @click="emit('dismiss')">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        </svg>
      </button>
    </div>
    <p class="key-recovery-guide__desc">{{ t('chat.key_recovery_guide.desc') }}</p>
    <div class="key-recovery-guide__actions">
      <van-button
        size="small"
        type="primary"
        class="key-recovery-guide__restore"
        data-test="key-recovery-restore"
        @click="emit('restore')">
        {{ t('chat.key_recovery_guide.action_restore') }}
      </van-button>
      <van-button size="small" plain data-test="key-recovery-settings" @click="emit('settings')">
        {{ t('chat.key_recovery_guide.action_settings') }}
      </van-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'

defineOptions({
  name: 'MobileKeyRecoveryGuide'
})

const emit = defineEmits<{
  restore: []
  settings: []
  dismiss: []
}>()

const { t } = useI18n()
</script>

<style scoped lang="scss">
/* QA-004：无法解密会话的密钥恢复引导横幅，使用统一设计 token */
.key-recovery-guide {
  margin: 12px 16px;
  padding: 12px;
  border-radius: var(--tjg-radius-sm, 8px);
  background-color: var(--tjg-color-info-50, var(--tjg-color-primary-50));
  border: 1px solid var(--tjg-color-info-100, transparent);

  &__head {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  &__icon {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
    color: var(--tjg-color-primary-500);
  }

  &__title {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: var(--tjg-font-size-sm);
    font-weight: 600;
    color: var(--tjg-text-primary);
  }

  &__close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    flex-shrink: 0;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--tjg-text-secondary);
    cursor: pointer;

    svg {
      width: 14px;
      height: 14px;
    }
  }

  &__desc {
    margin: 6px 0 10px;
    font-size: var(--tjg-font-size-xs);
    line-height: 1.5;
    color: var(--tjg-text-secondary);
  }

  &__actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
}
</style>
