import { createTestingPinia } from '@pinia/testing'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { feedbackMock, contactStoreMock, globalStoreMock } = vi.hoisted(() => ({
  feedbackMock: vi.fn(),
  contactStoreMock: {
    contactsList: [] as Array<{ userId: string; remark?: string; note?: string }>,
    setFriendNote: vi.fn(async () => true)
  },
  globalStoreMock: {} as Record<string, unknown>
}))

vi.mock('@/stores/domains/chat/contacts', () => ({
  useContactStore: () => contactStoreMock
}))

vi.mock('@/stores/domains/chat/chat', () => ({
  useChatStore: () => ({ updateSession: vi.fn() })
}))

vi.mock('@/stores/domains/widget/global', async () => {
  const { reactive, ref } = await import('vue')
  const store = reactive({
    currentSessionRoomId: ref('!dm:matrix.test'),
    currentSession: ref({
      type: 0,
      detailId: '@friend:matrix.test',
      account: '@friend',
      name: 'Friend'
    })
  })
  globalStoreMock.setSession = (session: Record<string, unknown>) => {
    store.currentSession = session as never
  }
  return { useGlobalStore: () => store }
})

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({ showFeedback: feedbackMock })
}))

vi.mock('@/composables/common/useClipboard', () => ({
  useClipboard: () => ({ write: vi.fn() })
}))

vi.mock('@/composables/room/useMyRoomInfoUpdater', () => ({
  useMyRoomInfoUpdater: () => ({ persistMyRoomInfo: vi.fn() })
}))

vi.mock('@/services/matrix/room/RoomFacade', () => ({
  matrixRoomActionFacade: { setRoomName: vi.fn(), setRoomAvatar: vi.fn() }
}))

vi.mock('@/router', () => ({ default: { push: vi.fn() } }))

vi.mock('@tauri-apps/plugin-log', () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }))

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))

import ChatSettingRoomInfo from '@/mobile/views/chat-room/components/ChatSettingRoomInfo.vue'

const remarkFieldStub = {
  name: 'ChatRemarkField',
  props: ['modelValue'],
  emits: ['update:modelValue', 'blur'],
  template: '<input data-testid="remark-field" :value="modelValue" />'
}

function mountRoomInfo(initialRemark = '') {
  return mount(ChatSettingRoomInfo, {
    props: {
      avatarMxc: '',
      groupInfo: null,
      announcements: [],
      initialRemark
    },
    global: {
      plugins: [createTestingPinia({ createSpy: vi.fn })],
      stubs: {
        ChatRemarkField: remarkFieldStub,
        ContactAliasField: true,
        'van-field': true,
        'van-button': true,
        'van-popup': true
      }
    }
  })
}

describe('ChatSettingRoomInfo 单聊备注回显', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    contactStoreMock.setFriendNote.mockResolvedValue(true)
    contactStoreMock.contactsList = [{ userId: '@friend:matrix.test', remark: '旧显示名', note: '新备注内容' }]
    ;(globalStoreMock.setSession as (session: Record<string, unknown>) => void)({
      type: 0,
      detailId: '@friend:matrix.test',
      account: '@friend',
      name: 'Friend'
    })
  })

  it('使用传入的 initialRemark（note）回显，并允许清空后保存', async () => {
    const wrapper = mountRoomInfo('新备注内容')
    await flushPromises()
    const field = wrapper.find('[data-testid="remark-field"]')
    expect((field.element as HTMLInputElement).value).toBe('新备注内容')

    const fieldComponent = wrapper.findComponent(remarkFieldStub)
    fieldComponent.vm.$emit('update:modelValue', '')
    fieldComponent.vm.$emit('blur')
    await flushPromises()
    expect(contactStoreMock.setFriendNote).toHaveBeenCalledWith('@friend:matrix.test', '')
    expect(feedbackMock.mock.calls.some((call) => call[0] === 'mobile_chat_setting.remark_updated')).toBe(true)
  })

  it('保存备注失败时不提示成功', async () => {
    contactStoreMock.setFriendNote.mockResolvedValue(false)
    const wrapper = mountRoomInfo('旧备注')
    await flushPromises()
    const fieldComponent = wrapper.findComponent(remarkFieldStub)
    fieldComponent.vm.$emit('update:modelValue', '新备注')
    fieldComponent.vm.$emit('blur')
    await flushPromises()
    expect(feedbackMock).toHaveBeenCalledWith('mobile_chat_setting.setting_failed', 'error')
    expect(feedbackMock).not.toHaveBeenCalledWith('mobile_chat_setting.remark_updated', expect.anything())
  })
})
