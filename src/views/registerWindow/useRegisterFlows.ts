import { computed } from 'vue'
import {
  DUMMY_STAGE,
  EMAIL_IDENTITY_STAGE,
  isRegistrationCaptchaEnabled,
  isRegistrationStageSupported,
  useAuthFlows
} from '@/composables/user/useAuthFlows'

/** 按服务端 /register 声明的 flows 渲染注册方式：未声明的阶段隐藏，flows 缺失/失败时保持既有行为 */
export function useRegisterFlows() {
  const { registrationFlows, reload } = useAuthFlows()
  void reload('registration')

  return {
    emailVerificationEnabled: computed(() =>
      isRegistrationStageSupported(registrationFlows.value, EMAIL_IDENTITY_STAGE)
    ),
    directRegistrationEnabled: computed(() => isRegistrationStageSupported(registrationFlows.value, DUMMY_STAGE)),
    smsCaptchaEnabled: computed(() => isRegistrationCaptchaEnabled(registrationFlows.value))
  }
}
