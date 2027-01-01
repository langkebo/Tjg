import { flushPromises, shallowMount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const {
  invokeMock,
  routerPushMock,
  routerReplaceMock,
  hasAuthenticatedSessionMock,
  useMittEmitMock,
  useMittOnMock,
  loggerErrorMock
} = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  routerPushMock: vi.fn(),
  routerReplaceMock: vi.fn(),
  hasAuthenticatedSessionMock: vi.fn(),
  useMittEmitMock: vi.fn(),
  useMittOnMock: vi.fn(),
  loggerErrorMock: vi.fn()
}))

class MockWorker {
  onerror: ((error: ErrorEvent) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null

  postMessage(): void {}

  terminate(): void {}
}

vi.stubGlobal('Worker', MockWorker as unknown as typeof Worker)

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock
}))

// invokeSilently 内部会先检查 hasTauriRuntime()，未 mock 时会 short-circuit 返回
vi.mock('@/utils/AppHarness', () => ({
  hasTauriRuntime: () => true
}))

vi.mock('@vueuse/core', () => ({
  useDebounceFn: (fn: (...args: unknown[]) => unknown) => fn
}))

vi.mock('pinia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pinia')>()

  return {
    ...actual,
    storeToRefs: (store: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(store).map(([key, value]) => [key, ref(value)]))
  }
})

vi.mock('vue-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-i18n')>()

  return {
    ...actual,
    useI18n: () => ({
      t: (key: string) =>
        (
          ({
            'login.status.logging_in': '登录中...',
            'login.button.login.default': '登录'
          }) as Record<string, string>
        )[key] || key
    })
  }
})

vi.mock('@/router', () => ({
  default: {
    push: routerPushMock,
    replace: routerReplaceMock
  }
}))

vi.mock('@/enums', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/enums')>()

  return {
    ...actual,
    MittEnum: {
      ...actual.MittEnum,
      MSG_INIT: 'MSG_INIT'
    }
  }
})

vi.mock('@/services/matrix/auth/SessionOrchestrator', () => ({
  sessionOrchestrator: {
    // 登录页挂载时会探测已有会话，默认未登录场景返回 false 以展示表单
    hasAuthenticatedSession: hasAuthenticatedSessionMock
  }
}))

vi.mock('@/services/matrix/auth/MatrixAuthService', () => ({
  MatrixAuthService: {
    requestEmailToken: vi.fn(),
    submitEmailToken: vi.fn(),
    register: vi.fn()
  }
}))

vi.mock('@/stores/domains/settings/mobile', () => ({
  useMobileStore: () => ({
    safeArea: {
      bottom: 0
    }
  })
}))

vi.mock('@/stores/domains/user/loginHistory', () => ({
  useLoginHistoriesStore: () => ({
    loginHistories: []
  })
}))

vi.mock('@/stores/domains/settings/setting', () => ({
  useSettingStore: () => ({
    autoLoginEnabled: false
  })
}))

vi.mock('@/utils/AvatarUtils', () => ({
  AvatarUtils: {
    getAvatarUrl: vi.fn(() => '')
  }
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    error: loggerErrorMock,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn()
  })
}))

vi.mock('@/utils/PlatformConstants', () => ({
  isAndroid: () => false,
  isIOS: () => false
}))

vi.mock('@/utils/Validate', () => ({
  validateAlphaNumeric: vi.fn(() => true),
  validateSpecialChar: vi.fn(() => true)
}))

const mobileLoadingRef = ref(false)
const mobileLoginTextRef = ref('登录')
const mobileLoginDisabledRef = ref(false)
const mobileLoginErrorRef = ref<string | null>(null)

vi.mock('@/shared/composables/useLoginFlow', () => ({
  useLoginFlow: () => ({
    normalLogin: vi.fn(),
    loading: mobileLoadingRef,
    loginText: mobileLoginTextRef,
    loginDisabled: mobileLoginDisabledRef,
    passwordLoginSupported: ref(true),
    passwordLoginNotice: ref<string | null>(null),
    lastLoginError: mobileLoginErrorRef,
    loadLoginFlowTypes: vi.fn(async () => {}),
    homeserverUrl: ref('https://matrix.example.com'),
    commitSelectedHomeserver: vi.fn(async () => 'https://matrix.example.com'),
    selectAccount: vi.fn(),
    deleteAccountHistory: vi.fn(),
    info: ref({
      account: '',
      password: '',
      avatar: '',
      name: '',
      uid: ''
    })
  })
}))

vi.mock('@/composables/common/useMitt', () => ({
  useMitt: {
    emit: useMittEmitMock,
    on: useMittOnMock
  }
}))

const MobileLogin = (await import('../login.vue')).default

describe('mobile login', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    history.replaceState({}, '', '/mobile/login')
    invokeMock.mockResolvedValue(undefined)
    hasAuthenticatedSessionMock.mockResolvedValue(false)
    routerPushMock.mockResolvedValue(undefined)
    routerReplaceMock.mockResolvedValue(undefined)
    localStorage.clear()
    mobileLoadingRef.value = false
    mobileLoginTextRef.value = '登录'
    mobileLoginDisabledRef.value = false
    mobileLoginErrorRef.value = null
  })

  it('登录失败时在表单下方持续展示错误文案（OA-01），而非仅短暂 toast', async () => {
    mobileLoginErrorRef.value = '账号或密码错误'

    const wrapper = shallowMount(MobileLogin, {
      global: {
        stubs: {
          MobileLayout: {
            template: '<div><slot /></div>'
          },
          Validation: true,
          'van-field': true,
          'van-button': true,
          'van-checkbox': true
        }
      }
    })
    await flushPromises()

    const alert = wrapper.find('[data-testid="mobile-login-error"]')
    expect(alert.exists()).toBe(true)
    expect(alert.attributes('role')).toBe('alert')
    expect(alert.text()).toBe('账号或密码错误')
  })

  it('restores the last chat room on cold start when an authenticated session exists', async () => {
    localStorage.setItem('tjg-mobile-last-chat-room', '!LZKsg:matrix.test')
    hasAuthenticatedSessionMock.mockResolvedValue(true)

    shallowMount(MobileLogin, {
      global: {
        stubs: {
          MobileLayout: {
            template: '<div><slot /></div>'
          },
          Validation: true,
          'van-field': true,
          'van-button': true,
          'van-checkbox': true
        }
      }
    })

    await flushPromises()

    expect(routerReplaceMock).toHaveBeenCalledWith({
      name: 'mobileChatMain',
      params: { roomId: '!LZKsg:matrix.test' }
    })
    expect(routerReplaceMock).not.toHaveBeenCalledWith('/mobile/message')
    expect(routerPushMock).not.toHaveBeenCalled()
  })

  it('falls back to the message list on cold start when no chat room is remembered', async () => {
    history.replaceState({}, '', '/mobile/login')
    hasAuthenticatedSessionMock.mockResolvedValue(true)

    shallowMount(MobileLogin, {
      global: {
        stubs: {
          MobileLayout: {
            template: '<div><slot /></div>'
          },
          Validation: true,
          'van-field': true,
          'van-button': true,
          'van-checkbox': true
        }
      }
    })

    await flushPromises()

    expect(routerReplaceMock).toHaveBeenCalledWith('/mobile/message')
    expect(routerPushMock).not.toHaveBeenCalled()
  })
})
