<template>
  <div v-if="visible" class="w-full flex flex-col gap-8px" data-test="sms-captcha-field">
    <div class="flex items-center gap-8px">
      <n-input
        v-model:value="target"
        class="flex-1"
        size="large"
        maxlength="11"
        :disabled="disabled || sending"
        :allow-input="onlyDigits"
        :placeholder="t('captcha.phone_placeholder')"
        :input-props="phoneInputProps"
        spellCheck="false"
        autoComplete="tel"
        inputMode="numeric"
        clearable
        @blur="handlePhoneBlur" />
    </div>

    <div class="flex items-center gap-8px">
      <n-input
        v-model:value="code"
        class="flex-1"
        size="large"
        maxlength="6"
        :disabled="disabled || sending || !captchaId"
        :allow-input="onlyDigits"
        :placeholder="t('captcha.code_placeholder')"
        :input-props="codeInputProps"
        spellCheck="false"
        autoComplete="one-time-code"
        inputMode="numeric"
        clearable />
      <n-button
        class="h-40px shrink-0"
        :loading="sending"
        :disabled="disabled || sending || countdown > 0"
        @click="handleSend">
        {{ sendButtonText }}
      </n-button>
    </div>

    <p v-if="displayError" class="text-12px color-[--tjg-color-danger-500] m-0" role="alert">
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

const onlyDigits = (value: string) => /^\d*$/.test(value)

const phoneInputProps = computed(() => ({
  inputmode: 'numeric' as const,
  'aria-required': props.required
}))

const codeInputProps = computed(() => ({
  inputmode: 'numeric' as const,
  'aria-required': props.required
}))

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
