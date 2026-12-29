<template>
  <!-- 第一步：昵称和密码 -->
  <div v-if="currentStep === 1" class="text-center w-80% max-w-375px flex flex-col gap-16px">
    <van-field
      v-model="registerInfo.nickName"
      maxlength="8"
      :formatter="filterNoSideSpace"
      format-trigger="onChange"
      :placeholder="registerNamePH"
      @focus="registerNamePH = ''"
      @blur="registerNamePH = t('login.mobile.register.input.nickname')"
      clearable
      autocomplete="off"
      :spellcheck="false"
      autocorrect="off"
      autocapitalize="off" />

    <Validation
      v-if="registerInfo.nickName"
      :value="registerInfo.nickName"
      :message="t('login.mobile.register.pass_validate_info.valid_nickname')"
      :validator="validateUsername" />

    <van-field
      class="pl-16px"
      v-model="registerInfo.password"
      :type="showRegPassword ? 'text' : 'password'"
      :formatter="filterNoSideSpace"
      format-trigger="onChange"
      :placeholder="registerPasswordPH"
      @focus="registerPasswordPH = ''"
      @blur="registerPasswordPH = t('login.mobile.register.input.password')"
      clearable
      autocomplete="off"
      :spellcheck="false"
      autocorrect="off"
      autocapitalize="off"
      :right-icon="showRegPassword ? 'eye-o' : 'closed-eye'"
      @click-right-icon="showRegPassword = !showRegPassword" />

    <van-field
      class="pl-16px"
      v-model="registerInfo.confirmPassword"
      :type="showConfirmPassword ? 'text' : 'password'"
      :formatter="filterNoSideSpace"
      format-trigger="onChange"
      :placeholder="confirmPasswordPH"
      @focus="confirmPasswordPH = ''"
      @blur="confirmPasswordPH = t('login.mobile.register.input.confirm_password')"
      clearable
      autocomplete="off"
      :spellcheck="false"
      autocorrect="off"
      autocapitalize="off"
      :right-icon="showConfirmPassword ? 'eye-o' : 'closed-eye'"
      @click-right-icon="showConfirmPassword = !showConfirmPassword" />

    <!-- 短信验证码（仅后端启用注册验证码时展示且必填） -->
    <MobileSmsCaptchaField
      :visible="smsCaptchaEnabled"
      :required="smsCaptchaEnabled"
      :disabled="registerLoading"
      v-model:target="smsTarget"
      v-model:code="smsCode"
      v-model:captcha-id="smsCaptchaId" />

    <!-- 密码提示信息 -->
    <div v-if="registerInfo.password" class="flex flex-col gap-10px mt-8px">
      <Validation
        :value="registerInfo.password"
        :message="t('login.mobile.register.pass_validate_info.minlength', { len: 8 })"
        :validator="validatePasswordMinLength" />
      <Validation
        :value="registerInfo.password"
        :message="t('login.mobile.register.pass_validate_info.valid_characters')"
        :validator="validateAlphaNumeric" />
      <Validation
        :value="registerInfo.password"
        :message="t('login.mobile.register.pass_validate_info.must_special_char')"
        :validator="validateSpecialChar" />
    </div>

    <!-- 协议 -->
    <div class="flex items-center justify-center gap-6px mt-10px">
      <van-checkbox
        v-model="registerProtocol"
        shape="square"
        icon-size="16px"
        :aria-label="t('login.term.checkout.agree_label')" />
      <div class="text-12px color-[--tjg-text-secondary] cursor-default lh-14px">
        <span>{{ t('login.term.checkout.text1') }}</span>
        <span
          v-clickable
          @click.stop="emit('to-service-agreement')"
          class="color-[--tjg-color-primary-600] cursor-pointer">
          {{ t('login.term.checkout.text2') }}
        </span>
        <span>{{ t('login.term.checkout.text3') }}</span>
        <span
          v-clickable
          @click.stop="emit('to-privacy-agreement')"
          class="color-[--tjg-color-primary-600] cursor-pointer">
          {{ t('login.term.checkout.text4') }}
        </span>
      </div>
    </div>

    <van-button
      :loading="registerLoading"
      :disabled="!isStep1Valid"
      block
      class="mt-8px mb-50px gradient-button"
      @click="handleRegisterStep">
      <span>{{ smsCaptchaEnabled ? t('auth.register.actions.submit') : t('login.mobile.register.btn.next') }}</span>
    </van-button>
  </div>

  <!-- 第二步：邮箱和验证码 -->
  <RegisterEmailVerifyStep
    v-else-if="currentStep === 2"
    v-model:email="registerInfo.email"
    v-model:code="registerInfo.code"
    :loading="registerLoading"
    :send-loading="sendCodeLoading"
    :countdown="sendCodeCountdown"
    :submit-disabled="isStep2Valid"
    @send-code="handleSendEmailCode"
    @submit="handleRegisterComplete" />
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import Validation from '@/components/common/Validation.vue'
import { isValidSmsPhone } from '@/composables/auth/useSmsCaptcha'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import {
  EMAIL_IDENTITY_STAGE,
  isRegistrationCaptchaEnabled,
  isRegistrationStageSupported,
  useAuthFlows
} from '@/composables/user/useAuthFlows'
import { useSessionActions } from '@/composables/user/useSessionActions'
import type { RegisterUserReq } from '@/services/types'
import { createLogger } from '@/utils/Logger'
import {
  validateAlphaNumeric,
  validatePasswordMinLength,
  validateSpecialChar,
  validateUsername
} from '@/utils/Validate'
import { useSendCodeCountdown } from '../../composables/useSendCodeCountdown'
import MobileSmsCaptchaField from './MobileSmsCaptchaField.vue'
import {
  isValidRegisterEmail,
  isValidRegisterSmsCaptcha,
  isValidRegisterStep1,
  isValidRegisterStep2
} from './mobileRegisterValidation'
import RegisterEmailVerifyStep from './RegisterEmailVerifyStep.vue'
import { useMobileRegisterSubmit } from './useMobileRegisterSubmit'

const logger = createLogger('MobileRegisterForm')
const { register: registerAccount, registerWithCaptcha, requestEmailToken, submitEmailToken } = useSessionActions()

interface LocalRegisterInfo extends RegisterUserReq {}

const { t } = useI18n()
const { showFeedback } = useActionFeedback()

const props = defineProps<{
  activeTab: 'login' | 'register'
}>()

const emit = defineEmits<{
  (e: 'registered', account: string): void
  (e: 'to-service-agreement'): void
  (e: 'to-privacy-agreement'): void
}>()

const GENERAL_USER_SYSTEM_TYPE = 2
const currentStep = ref(1)

const registerInfo = ref<LocalRegisterInfo>({
  nickName: '',
  email: '',
  password: '',
  confirmPassword: '',
  code: '',
  uuid: '',
  avatar: '',
  key: 'REGISTER_EMAIL',
  systemType: GENERAL_USER_SYSTEM_TYPE
})

const registerNamePH = ref(t('login.mobile.register.input.nickname'))
const registerPasswordPH = ref(t('login.mobile.register.input.password'))
const confirmPasswordPH = ref(t('login.mobile.register.input.confirm_password'))
const registerProtocol = ref(true)
const registerLoading = ref(false)
const sendCodeLoading = ref(false)
const emailSessionId = ref('')
const emailClientSecret = ref('')
const smsTarget = ref('')
const smsCode = ref('')
const smsCaptchaId = ref('')

const {
  sendCodeCountdown,
  startCountdown: startSendCodeCountdown,
  stopCountdown: stopSendCodeCountdown
} = useSendCodeCountdown('mobile_register_email_timer')

const showRegPassword = ref(false)
const showConfirmPassword = ref(false)

const filterNoSideSpace = (value: string) => value.replace(/^\s+|\s+$/g, '')

const isEmailValid = computed(() => isValidRegisterEmail(registerInfo.value.email))

// 按服务端 /register 声明的 flows 渲染注册方式：声明注册验证码阶段时展示短信验证码且必填
const { registrationFlows, reload: reloadAuthFlows } = useAuthFlows()
const smsCaptchaEnabled = computed(() => isRegistrationCaptchaEnabled(registrationFlows.value))
const isSmsCaptchaValid = computed(() => isValidRegisterSmsCaptcha(smsTarget.value, smsCode.value, smsCaptchaId.value))

const isStep1Valid = computed(() =>
  isValidRegisterStep1({
    nickName: registerInfo.value.nickName,
    password: registerInfo.value.password,
    confirmPassword: registerInfo.value.confirmPassword,
    registerProtocol: registerProtocol.value,
    smsCaptchaEnabled: smsCaptchaEnabled.value,
    smsTarget: smsTarget.value,
    smsCode: smsCode.value,
    smsCaptchaId: smsCaptchaId.value
  })
)

const isStep2Valid = computed(() =>
  isValidRegisterStep2({
    email: isEmailValid.value ? registerInfo.value.email : '',
    code: registerInfo.value.code,
    emailSessionId: emailSessionId.value,
    emailClientSecret: emailClientSecret.value
  })
)

const resetRegisterForm = () => {
  registerInfo.value = {
    nickName: '',
    email: '',
    password: '',
    confirmPassword: '',
    code: '',
    uuid: '',
    avatar: '',
    systemType: GENERAL_USER_SYSTEM_TYPE,
    key: 'REGISTER_EMAIL'
  } as LocalRegisterInfo
  currentStep.value = 1
  registerNamePH.value = t('login.mobile.register.input.nickname')
  registerPasswordPH.value = t('login.mobile.register.input.password')
  confirmPasswordPH.value = t('login.mobile.register.input.confirm_password')
  sendCodeLoading.value = false
  emailSessionId.value = ''
  emailClientSecret.value = ''
  smsTarget.value = ''
  smsCode.value = ''
  smsCaptchaId.value = ''
  stopSendCodeCountdown()
}

// 未声明邮箱身份阶段时跳过第二步直接注册
const emailVerificationEnabled = computed(() =>
  isRegistrationStageSupported(registrationFlows.value, EMAIL_IDENTITY_STAGE)
)

const handleRegisterStep = async () => {
  if (smsCaptchaEnabled.value) {
    if (!isSmsCaptchaValid.value) {
      showFeedback(isValidSmsPhone(smsTarget.value) ? t('captcha.code_invalid') : t('captcha.phone_invalid'), 'warning')
      return
    }
    await handleSmsCaptchaRegister()
    return
  }
  if (emailVerificationEnabled.value) {
    currentStep.value = 2
    return
  }
  await handleDirectRegister()
}

const { handleSmsCaptchaRegister, handleDirectRegister, handleSendEmailCode, handleRegisterComplete } =
  useMobileRegisterSubmit({
    t,
    showFeedback,
    logger,
    actions: { register: registerAccount, registerWithCaptcha, requestEmailToken, submitEmailToken },
    registerInfo,
    registerLoading,
    sendCodeLoading,
    emailSessionId,
    emailClientSecret,
    smsCaptchaId,
    smsCode,
    sendCodeCountdown,
    startSendCodeCountdown,
    isEmailValid,
    isStep2Valid,
    onRegistered: (account) => emit('registered', account)
  })

watch(
  () => props.activeTab,
  (newTab) => {
    stopSendCodeCountdown()
    sendCodeLoading.value = false
    if (newTab === 'login') {
      resetRegisterForm()
    }
  }
)

onMounted(() => {
  void reloadAuthFlows('registration')
})
</script>

<style scoped lang="scss">
@use '@/styles/scss/login-fields';
@use '@/styles/scss/login';
</style>
