import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getLoginFlowTypesMock, getRegistrationFlowsMock } = vi.hoisted(() => ({
  getLoginFlowTypesMock: vi.fn(),
  getRegistrationFlowsMock: vi.fn()
}))

vi.mock('@/services/matrix/auth/MatrixAuthService', () => ({
  MatrixAuthService: {
    getLoginFlowTypes: getLoginFlowTypesMock,
    getRegistrationFlows: getRegistrationFlowsMock
  }
}))

import {
  DUMMY_STAGE,
  EMAIL_IDENTITY_STAGE,
  isRegistrationCaptchaEnabled,
  isRegistrationStageSupported,
  PASSWORD_LOGIN_FLOW,
  REGISTRATION_CAPTCHA_STAGE,
  resolveRenderableLoginFlowTypes,
  useAuthFlows
} from '../useAuthFlows'

describe('useAuthFlows', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getLoginFlowTypesMock.mockResolvedValue(['m.login.password', 'm.login.token'])
    getRegistrationFlowsMock.mockResolvedValue([{ stages: ['m.login.email.identity', 'm.login.dummy'] }])
  })

  it('reload 后透传服务端声明的登录与注册 flows', async () => {
    const { loginFlowTypes, registrationFlows, loading, error, reload } = useAuthFlows()

    expect(loading.value).toBe(false)
    const pending = reload()
    expect(loading.value).toBe(true)
    await pending

    expect(loading.value).toBe(false)
    expect(error.value).toBeNull()
    expect(loginFlowTypes.value).toEqual(['m.login.password', 'm.login.token'])
    expect(registrationFlows.value).toEqual([{ stages: ['m.login.email.identity', 'm.login.dummy'] }])
    expect(getLoginFlowTypesMock).toHaveBeenCalledTimes(1)
    expect(getRegistrationFlowsMock).toHaveBeenCalledTimes(1)
  })

  it('reload 可再次拉取', async () => {
    const { loginFlowTypes, reload } = useAuthFlows()
    await reload()
    getLoginFlowTypesMock.mockResolvedValueOnce(['m.login.password'])
    await reload()

    expect(loginFlowTypes.value).toEqual(['m.login.password'])
    expect(getLoginFlowTypesMock).toHaveBeenCalledTimes(2)
  })

  it('按范围按需加载：reload(registration) 只拉注册 flows，reload(login) 只拉登录 flows', async () => {
    const registrationOnly = useAuthFlows()
    await registrationOnly.reload('registration')
    expect(getRegistrationFlowsMock).toHaveBeenCalledTimes(1)
    expect(getLoginFlowTypesMock).not.toHaveBeenCalled()
    expect(registrationOnly.registrationFlows.value).toEqual([{ stages: ['m.login.email.identity', 'm.login.dummy'] }])

    vi.clearAllMocks()
    getLoginFlowTypesMock.mockResolvedValue(['m.login.password'])
    const loginOnly = useAuthFlows()
    await loginOnly.reload('login')
    expect(getLoginFlowTypesMock).toHaveBeenCalledTimes(1)
    expect(getRegistrationFlowsMock).not.toHaveBeenCalled()
    expect(loginOnly.loginFlowTypes.value).toEqual(['m.login.password'])
  })

  it('登录 flows 失败时记录 error，且不清空已成功的注册 flows', async () => {
    getLoginFlowTypesMock.mockRejectedValueOnce(new Error('login flows down'))
    const { loginFlowTypes, registrationFlows, loading, error, reload } = useAuthFlows()

    await reload()

    expect(loading.value).toBe(false)
    expect(error.value).toBeInstanceOf(Error)
    expect(loginFlowTypes.value).toEqual([])
    expect(registrationFlows.value).toEqual([{ stages: ['m.login.email.identity', 'm.login.dummy'] }])
  })

  it('注册 flows 失败时记录 error，且不清空已成功的登录 flows', async () => {
    getRegistrationFlowsMock.mockRejectedValueOnce(new Error('register flows down'))
    const { loginFlowTypes, registrationFlows, loading, error, reload } = useAuthFlows()

    await reload()

    expect(loading.value).toBe(false)
    expect(error.value).toBeInstanceOf(Error)
    expect(registrationFlows.value).toEqual([])
    expect(loginFlowTypes.value).toEqual(['m.login.password', 'm.login.token'])
  })

  it('未知登录 flow 被隐藏；空声明保留密码兜底，明确不含密码时返回空', () => {
    expect(resolveRenderableLoginFlowTypes([])).toEqual([PASSWORD_LOGIN_FLOW])
    expect(resolveRenderableLoginFlowTypes(['m.login.sso', 'm.login.token'])).toEqual([])
    expect(resolveRenderableLoginFlowTypes(['m.login.password', 'm.login.sso'])).toEqual([PASSWORD_LOGIN_FLOW])
  })

  it('注册阶段按服务端声明判定，无 flows 时保持既有行为', () => {
    expect(isRegistrationStageSupported([], EMAIL_IDENTITY_STAGE)).toBe(true)
    expect(isRegistrationStageSupported([], DUMMY_STAGE)).toBe(true)
    expect(isRegistrationStageSupported([{ stages: ['m.login.email.identity'] }], EMAIL_IDENTITY_STAGE)).toBe(true)
    expect(isRegistrationStageSupported([{ stages: ['m.login.email.identity'] }], DUMMY_STAGE)).toBe(false)
    expect(isRegistrationStageSupported([{ stages: ['m.login.dummy'] }], EMAIL_IDENTITY_STAGE)).toBe(false)
    expect(isRegistrationStageSupported([{ stages: ['m.login.dummy'] }], DUMMY_STAGE)).toBe(true)
  })

  it('存在可完成流程时，含未知 stage 的流程整体隐藏、不参与判定', () => {
    const flows = [{ stages: [EMAIL_IDENTITY_STAGE] }, { stages: ['m.login.recaptcha', DUMMY_STAGE] }]

    expect(isRegistrationStageSupported(flows, EMAIL_IDENTITY_STAGE)).toBe(true)
    expect(isRegistrationStageSupported(flows, DUMMY_STAGE)).toBe(false)
  })

  it('全部流程都含未知 stage 时退化为既有行为（全部显示）', () => {
    const flows = [{ stages: ['m.login.recaptcha', DUMMY_STAGE] }]

    expect(isRegistrationStageSupported(flows, EMAIL_IDENTITY_STAGE)).toBe(true)
    expect(isRegistrationStageSupported(flows, DUMMY_STAGE)).toBe(true)
  })

  it('仅当后端明确声明 registration_captcha 阶段时判定短信验证码注册开启', () => {
    expect(isRegistrationCaptchaEnabled([])).toBe(false)
    expect(isRegistrationCaptchaEnabled([{ stages: [EMAIL_IDENTITY_STAGE, DUMMY_STAGE] }])).toBe(false)
    expect(isRegistrationCaptchaEnabled([{ stages: [REGISTRATION_CAPTCHA_STAGE] }])).toBe(true)
  })

  it('后端开启注册验证码时隐藏邮箱与免验证直注册阶段', () => {
    const flows = [{ stages: [REGISTRATION_CAPTCHA_STAGE] }]

    expect(isRegistrationStageSupported(flows, EMAIL_IDENTITY_STAGE)).toBe(false)
    expect(isRegistrationStageSupported(flows, DUMMY_STAGE)).toBe(false)
    expect(isRegistrationCaptchaEnabled(flows)).toBe(true)
  })
})
