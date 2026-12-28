<template>
  <div v-if="visible" class="w-full flex flex-col gap-10px" data-test="mobile-sms-captcha-field">
    <van-field
      v-model="target"
      type="tel"
      maxlength="11"
      :formatter="digitsOnly"
      format-trigger="onChange"
      :disabled="disabled || sending"
      :placeholder="t('captcha.phone_placeholder')"
      :aria-required="required ? 'true' : undefined"
      clearable
      autocomplete="tel"
      :spellcheck="false"
      autocorrect="off"
      autocapitalize="off"
      @blur="handlePhoneBlur" />

    <div class="flex items-center gap-10px">
      <van-field
        v-model="code"
        type="digit"
        maxlength="6"
        class="flex-1"
        :formatter="digitsOnly"
        format-trigger="onChange"
        :disabled="disabled || sending || !captchaId"
        :placeholder="t('captcha.code_placeholder')"
        :aria-required="required ? 'true' : undefined"
        clearable
        autocomplete="one-time-code"
        :spellcheck="false"
        autocorrect="off"
        autocapitalize="off" />

      <van-button
        class="flex-shrink-0 gradient-button"
        :loading="sending"
        :disabled="disabled || sending || countdown > 0"
        size="small"
        @click="handleSend">
        <span>{{ sendButtonText }}</span>
      </van-button>
    </div>

    <p v-if="displayError" class="text-12px color-[--tjg-color-danger-500] m-0 text-left" role="alert">
      {{ displayError }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSmsCaptcha } from '@/composables/auth/useSmsCaptcha'

const props = withDefaults(
  defineProps<{
    /** 是否展示短信验证码输入区，默认隐藏且非必填 */
    visible?: boolean
    /** 展示时是否必填 */
    required?: boolean
    disabled?: boolean
  }>(),
  { visible: false, required: false, disabled: false }
)

const target = defineModel<string>('target', { default: '' })
const code = defineModel<string>('code', { default: '' })
const captchaId = defineModel<string>('captchaId', { default: '' })

const { t } = useI18n()
const { sending, countdown, errorMessage, isCodeValid, validatePhone, send } = useSmsCaptcha({
  target,
  code,
  captchaId
})

const digitsOnly = (value: string) => value.replace(/\D/g, '')

const sendButtonText = computed(() => {
  if (countdown.value > 0) {
    return t('captcha.resend_in', { seconds: countdown.value })
  }
  return t('captcha.send')
})

const displayError = computed(() => {
  if (errorMessage.value) return errorMessage.value
  if (code.value.length > 0 && captchaId.value && !isCodeValid.value) {
    return t('captcha.code_invalid')
  }
  return null
})

const handlePhoneBlur = () => {
  if (target.value.length > 0) {
    validatePhone()
  }
}

const handleSend = async () => {
  await send()
}
</script>

<style scoped lang="scss">
@use '@/styles/scss/login-fields';
@use '@/styles/scss/login';
</style>
