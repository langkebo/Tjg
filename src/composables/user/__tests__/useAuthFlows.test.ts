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
  EMAIL_IDENTITY_STAGE,
  isRegistrationStageSupported,
  PASSWORD_LOGIN_FLOW,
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

  it('服务端 flows 请求失败时记录 error 且不抛出', async () => {
    getLoginFlowTypesMock.mockRejectedValueOnce(new Error('login flows down'))
    const { loginFlowTypes, registrationFlows, loading, error, reload } = useAuthFlows()

    await reload()

    expect(loading.value).toBe(false)
    expect(error.value).toBeInstanceOf(Error)
    expect(loginFlowTypes.value).toEqual([])
    expect(registrationFlows.value).toEqual([])
  })

  it('reload 可再次拉取', async () => {
    const { loginFlowTypes, reload } = useAuthFlows()
    await reload()
    getLoginFlowTypesMock.mockResolvedValueOnce(['m.login.password'])
    await reload()

    expect(loginFlowTypes.value).toEqual(['m.login.password'])
    expect(getLoginFlowTypesMock).toHaveBeenCalledTimes(2)
  })

  it('未知登录 flow 被隐藏，但保留密码登录兜底', () => {
    expect(resolveRenderableLoginFlowTypes([])).toEqual([PASSWORD_LOGIN_FLOW])
    expect(resolveRenderableLoginFlowTypes(['m.login.sso', 'm.login.token'])).toEqual([PASSWORD_LOGIN_FLOW])
    expect(resolveRenderableLoginFlowTypes(['m.login.password', 'm.login.sso'])).toEqual([PASSWORD_LOGIN_FLOW])
  })

  it('注册阶段按服务端声明判定，未知阶段隐藏且无 flows 时保持既有行为', () => {
    expect(isRegistrationStageSupported([], EMAIL_IDENTITY_STAGE)).toBe(true)
    expect(isRegistrationStageSupported([{ stages: ['m.login.recaptcha'] }], EMAIL_IDENTITY_STAGE)).toBe(true)
    expect(isRegistrationStageSupported([{ stages: ['m.login.email.identity'] }], EMAIL_IDENTITY_STAGE)).toBe(true)
    expect(isRegistrationStageSupported([{ stages: ['m.login.email.identity'] }], 'm.login.dummy')).toBe(false)
    expect(isRegistrationStageSupported([{ stages: ['m.login.dummy'] }], EMAIL_IDENTITY_STAGE)).toBe(false)
    expect(isRegistrationStageSupported([{ stages: ['m.login.dummy'] }], 'm.login.dummy')).toBe(true)
    // 含未知 stage 的流程整体隐藏（不能只取其中的 dummy 当作可完成流程）
    expect(isRegistrationStageSupported([{ stages: ['m.login.recaptcha', 'm.login.dummy'] }], 'm.login.dummy')).toBe(
      true
    )
  })
})
