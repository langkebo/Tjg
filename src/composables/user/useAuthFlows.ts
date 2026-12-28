import { ref } from 'vue'
import { MatrixAuthService, type RegistrationFlow } from '@/services/matrix/auth/MatrixAuthService'

/** 客户端唯一实现的登录 flow（密码登录） */
export const PASSWORD_LOGIN_FLOW = 'm.login.password'
/** 注册流程中邮箱身份验证阶段 */
export const EMAIL_IDENTITY_STAGE = 'm.login.email.identity'
/** 注册流程中免验证直注册阶段 */
export const DUMMY_STAGE = 'm.login.dummy'
/** 注册流程中短信/邮箱验证码校验阶段（后端 enable_registration_captcha 开启时下发） */
export const REGISTRATION_CAPTCHA_STAGE = 'm.login.registration_captcha'

/** flows 拉取范围：登录页只取登录 flows，注册页只取注册 flows，避免无收益的额外请求 */
export type AuthFlowsScope = 'all' | 'login' | 'registration'

const KNOWN_REGISTRATION_STAGES = new Set<string>([EMAIL_IDENTITY_STAGE, DUMMY_STAGE, REGISTRATION_CAPTCHA_STAGE])

/**
 * 渲染用登录 flow：仅保留客户端已知且支持的 flow，未知 flow 隐藏。
 * - 服务端未声明任何 flow（空数组：加载失败/未配置）时回退密码登录兜底；
 * - 服务端明确声明了 flows 但不含 `m.login.password` 时返回空数组，
 *   由登录页展示「该服务器不支持密码登录」并禁用提交。
 */
export function resolveRenderableLoginFlowTypes(flowTypes: readonly string[]): string[] {
  if (flowTypes.length === 0) return [PASSWORD_LOGIN_FLOW]
  return flowTypes.filter((type) => type === PASSWORD_LOGIN_FLOW)
}

/** 客户端可完成的注册流程：仅保留全部 stage 均已知的流程（含未知 stage 的流程整体隐藏） */
function getSupportedRegistrationFlows(flows: readonly RegistrationFlow[]): RegistrationFlow[] {
  return flows.filter(
    (flow) => flow.stages.length > 0 && flow.stages.every((stage) => KNOWN_REGISTRATION_STAGES.has(stage))
  )
}

/**
 * 注册阶段是否按服务端声明可用：
 * - flows 未声明（加载中 / 失败 / 空数组）时保持既有行为（回退 true）
 * - 服务端只声明了未知流程时全部隐藏，同样回退既有行为
 * - 「免验证直注册」要求存在无需邮箱的完整 dummy 流程；邮箱阶段要求被某个可完成流程声明
 */
export function isRegistrationStageSupported(flows: readonly RegistrationFlow[], stage: string): boolean {
  if (flows.length === 0) return true
  const supported = getSupportedRegistrationFlows(flows)
  if (supported.length === 0) return true
  if (stage === DUMMY_STAGE) {
    return supported.some((flow) => flow.stages.includes(DUMMY_STAGE) && !flow.stages.includes(EMAIL_IDENTITY_STAGE))
  }
  return supported.some((flow) => flow.stages.includes(stage))
}

/**
 * 后端注册验证码（短信验证码）是否启用：
 * 仅当服务端 /register flows 明确声明 `m.login.registration_captcha` 时返回 true；
 * flows 未加载、加载失败或未声明该阶段时返回 false，保持既有注册流程不受影响。
 */
export function isRegistrationCaptchaEnabled(flows: readonly RegistrationFlow[]): boolean {
  return flows.some((flow) => flow.stages.includes(REGISTRATION_CAPTCHA_STAGE))
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

/**
 * 动态读取服务端声明的登录 / 注册流程。
 * 失败时记录 error 并清空失败侧的 flows，由页面按「密码兜底 / 既有注册流程」回退；
 * 登录与注册 flows 各自独立捕获，一方失败不影响另一方已成功的结果。
 */
export function useAuthFlows() {
  const loginFlowTypes = ref<string[]>([])
  const registrationFlows = ref<RegistrationFlow[]>([])
  const loading = ref(false)
  const error = ref<Error | null>(null)

  async function loadLoginFlowTypes(): Promise<Error | null> {
    try {
      loginFlowTypes.value = await MatrixAuthService.getLoginFlowTypes()
      return null
    } catch (err) {
      loginFlowTypes.value = []
      return toError(err)
    }
  }

  async function loadRegistrationFlows(): Promise<Error | null> {
    try {
      registrationFlows.value = await MatrixAuthService.getRegistrationFlows()
      return null
    } catch (err) {
      registrationFlows.value = []
      return toError(err)
    }
  }

  async function reload(scope: AuthFlowsScope = 'all'): Promise<void> {
    loading.value = true
    error.value = null
    try {
      const tasks: Array<Promise<Error | null>> = []
      if (scope === 'all' || scope === 'login') tasks.push(loadLoginFlowTypes())
      if (scope === 'all' || scope === 'registration') tasks.push(loadRegistrationFlows())
      const errors = (await Promise.all(tasks)).filter((item): item is Error => item !== null)
      error.value = errors[0] ?? null
    } finally {
      loading.value = false
    }
  }

  return { loginFlowTypes, registrationFlows, loading, error, reload }
}
