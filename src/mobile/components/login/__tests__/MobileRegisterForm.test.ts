import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'

const mocks = vi.hoisted(() => ({
  registerMock: vi.fn(),
  registerWithCaptchaMock: vi.fn(),
  sendCaptchaMock: vi.fn(),
  requestEmailTokenMock: vi.fn(),
  submitEmailTokenMock: vi.fn(),
  showFeedbackMock: vi.fn(),
  getRegistrationFlowsMock: vi.fn()
}))

vi.mock('@/composables/user/useSessionActions', () => ({
  useSessionActions: () => ({
    register: mocks.registerMock,
    registerWithCaptcha: mocks.registerWithCaptchaMock,
    requestEmailToken: mocks.requestEmailTokenMock,
    submitEmailToken: mocks.submitEmailTokenMock
  })
}))

vi.mock('@/services/matrix/auth/MatrixAuthService', () => ({
  MatrixAuthService: {
    getLoginFlowTypes: vi.fn().mockResolvedValue(['m.login.password']),
    getRegistrationFlows: mocks.getRegistrationFlowsMock,
    sendCaptcha: mocks.sendCaptchaMock
  }
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({ showFeedback: mocks.showFeedbackMock })
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() })
}))

vi.mock('@/mobile/composables/useSendCodeCountdown', async () => {
  const { ref } = await import('vue')
  return {
    useSendCodeCountdown: () => ({
      sendCodeCountdown: ref(0),
      startCountdown: vi.fn(),
      stopCountdown: vi.fn()
    })
  }
})

const VanFieldStub = defineComponent({
  name: 'VanField',
  props: { modelValue: { type: String, default: '' } },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    return () =>
      h('input', {
        value: props.modelValue,
        onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value)
      })
  }
})

const VanButtonStub = defineComponent({
  name: 'VanButton',
  props: { disabled: { type: Boolean, default: false }, loading: { type: Boolean, default: false } },
  emits: ['click'],
  setup(props, { emit, slots }) {
    return () => h('button', { disabled: props.disabled, onClick: () => emit('click') }, slots.default?.())
  }
})

const VanCheckboxStub = defineComponent({
  name: 'VanCheckbox',
  props: { modelValue: { type: Boolean, default: false } },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    return () =>
      h('input', {
        type: 'checkbox',
        checked: props.modelValue,
        onChange: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).checked)
      })
  }
})

const MobileRegisterForm = (await import('../MobileRegisterForm.vue')).default

const mountForm = async () => {
  const wrapper = mount(MobileRegisterForm, {
    props: { activeTab: 'register' },
    global: {
      stubs: {
        'van-field': VanFieldStub,
        'van-button': VanButtonStub,
        'van-checkbox': VanCheckboxStub,
        Validation: true,
        RegisterEmailVerifyStep: { name: 'RegisterEmailVerifyStep', template: '<div data-test="email-step" />' }
      },
      directives: { clickable: {} }
    }
  })
  await flushPromises()
  return wrapper
}

const fillStep1 = async (wrapper: VueWrapper) => {
  const inputs = wrapper.findAll('input')
  await inputs[0].setValue('alice')
  await inputs[1].setValue('Secret1!')
  await inputs[2].setValue('Secret1!')
}

describe('MobileRegisterForm 按服务端注册 flows 渲染', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getRegistrationFlowsMock.mockResolvedValue([{ stages: ['m.login.email.identity', 'm.login.dummy'] }])
    mocks.registerMock.mockResolvedValue(undefined)
    mocks.registerWithCaptchaMock.mockResolvedValue(undefined)
    mocks.sendCaptchaMock.mockResolvedValue({ captchaId: 'cap-1', expiresIn: 300, captchaType: 'sms' })
  })

  it('服务端声明邮箱身份阶段时进入第二步邮箱验证，不直接注册', async () => {
    const wrapper = await mountForm()
    await fillStep1(wrapper)

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="email-step"]').exists()).toBe(true)
    expect(mocks.registerMock).not.toHaveBeenCalled()
  })

  it('服务端只声明 dummy 阶段时跳过邮箱验证直接注册并通知父级', async () => {
    mocks.getRegistrationFlowsMock.mockResolvedValue([{ stages: ['m.login.dummy'] }])
    const wrapper = await mountForm()
    await fillStep1(wrapper)

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(mocks.registerMock).toHaveBeenCalledWith('alice', 'Secret1!')
    expect(wrapper.emitted('registered')).toEqual([['alice']])
    expect(mocks.showFeedbackMock).toHaveBeenCalledWith('login.mobile.register_success', 'success')
    expect(wrapper.find('[data-test="email-step"]').exists()).toBe(false)
  })

  it('服务端声明注册验证码阶段时展示短信验证码，校验通过后才允许注册', async () => {
    mocks.getRegistrationFlowsMock.mockResolvedValue([{ stages: ['m.login.registration_captcha'] }])
    const wrapper = await mountForm()

    expect(wrapper.find('[data-test="mobile-sms-captcha-field"]').exists()).toBe(true)
    const inputs = wrapper.findAll('input')
    await inputs[0].setValue('alice')
    await inputs[1].setValue('Secret1!')
    await inputs[2].setValue('Secret1!')
    await inputs[3].setValue('13800138000')

    const buttons = wrapper.findAll('button')
    const sendButton = buttons[0]
    const submitButton = buttons[buttons.length - 1]
    expect(submitButton.attributes('disabled')).toBeDefined()

    await sendButton.trigger('click')
    await flushPromises()
    expect(mocks.sendCaptchaMock).toHaveBeenCalledWith('sms', '13800138000')
    expect(submitButton.attributes('disabled')).toBeDefined()

    await inputs[4].setValue('123456')
    await flushPromises()
    expect(submitButton.attributes('disabled')).toBeUndefined()

    await submitButton.trigger('click')
    await flushPromises()
    expect(mocks.registerWithCaptchaMock).toHaveBeenCalledWith('alice', 'Secret1!', 'cap-1', '123456')
    expect(mocks.registerMock).not.toHaveBeenCalled()
    expect(wrapper.emitted('registered')).toEqual([['alice']])
  })
})
