import { createTestingPinia } from '@pinia/testing'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { groupStoreMock, announcementStoreMock, avatarMock, feedbackMock, routerMock, state } = vi.hoisted(() => ({
  groupStoreMock: {
    isAdminOrLord: vi.fn(() => false),
    isCurrentLord: vi.fn(() => false),
    isAdmin: vi.fn(() => false),
    loadGroupInfo: vi.fn(),
    loadRoomMembers: vi.fn(),
    getUserListByRoomId: vi.fn(() => []),
    getUserInfo: vi.fn(),
    setRoomAvatar: vi.fn(),
    exitGroup: vi.fn()
  },
  announcementStoreMock: {
    announError: false,
    getGroupAnnouncementList: vi.fn()
  },
  avatarMock: {
    openAvatarCropper: vi.fn(),
    onSuccess: null as null | ((mxc: string) => Promise<void> | void)
  },
  feedbackMock: vi.fn(),
  routerMock: {
    currentRoute: { value: { name: '/message', query: {} as Record<string, string> } },
    push: vi.fn()
  },
  state: { canManage: false }
}))

vi.mock('@/stores/domains/chat/group', () => ({
  useGroupStore: () => groupStoreMock
}))

vi.mock('@/stores/domains/chat/announcement', () => ({
  useAnnouncementStore: () => announcementStoreMock
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({ showFeedback: feedbackMock })
}))

vi.mock('@/composables/user/useAvatarUpload', async () => {
  const { ref } = await import('vue')
  return {
    useAvatarUpload: (options: { onSuccess?: (mxc: string) => Promise<void> | void }) => {
      avatarMock.onSuccess = options.onSuccess ?? null
      return {
        localImageUrl: ref(''),
        showCropper: ref(false),
        openAvatarCropper: avatarMock.openAvatarCropper,
        handleFileChange: vi.fn(),
        handleCrop: vi.fn()
      }
    }
  }
})

vi.mock('@/services/matrix/MatrixEventService', () => ({
  matrixEventService: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), convertEventToMessage: vi.fn() }
}))

vi.mock('matrix-js-sdk', () => ({
  Direction: { Forward: 'f', Backward: 'b' },
  EventType: { Message: 'm.room.message' },
  PushRuleKind: {},
  Visibility: {},
  ClientEvent: {},
  RoomEvent: {},
  RoomStateEvent: {}
}))

vi.mock('@/composables/room/useRoomUpgradeFlow', () => ({
  useRoomUpgradeFlow: () => ({
    currentVersion: { value: '10' },
    availableVersions: { value: [] },
    targetVersion: { value: null },
    loading: { value: false },
    upgrading: { value: false },
    errorMessage: { value: null },
    canUpgrade: { value: false },
    hasVersions: { value: false },
    newerVersions: { value: [] },
    load: vi.fn(),
    upgrade: vi.fn(),
    resolveTargetVersion: vi.fn()
  })
}))

vi.mock('#/views/chat-room/MobileRoomUpgradeDialog.vue', () => ({
  default: { name: 'MobileRoomUpgradeDialog', template: '<div />', props: ['visible', 'roomId', 'canUpgrade'] }
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: { getCurrent: () => ({ label: 'home' }) }
}))

vi.mock('@tauri-apps/plugin-log', () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }))

vi.mock('@/router', () => ({ default: routerMock }))

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))

import ChatSetting from '@/mobile/views/chat-room/ChatSetting.vue'
import { useGlobalStore } from '@/stores/domains/widget/global'

const mountOptions = (initialRoomId = 'room-1', stubActions = true) => ({
  global: {
    plugins: [
      createTestingPinia({
        createSpy: vi.fn,
        stubActions,
        initialState: {
          global: { currentSessionRoomId: initialRoomId },
          session: {
            sessionList: [{ roomId: 'room-1', name: 'Test Group', type: 1, unreadCount: 0, activeTime: 0 }]
          }
        }
      })
    ],
    stubs: {
      AutoFixHeightPage: { template: '<div><slot name="header" /><slot name="container" /></div>' },
      HeaderBar: true,
      ChatSettingMemberSection: true,
      ChatSettingToggles: true,
      ChatSettingRoomInfo: {
        props: ['canEdit', 'initialRemark'],
        template:
          '<div data-testid="room-info" :data-can-edit="String(canEdit)" :data-initial-remark="initialRemark" />'
      },
      'van-cell-group': true,
      'van-cell': true,
      'van-field': true,
      'van-switch': true,
      'van-button': true,
      'van-tag': true,
      'van-dialog': true,
      'van-loading': true,
      'van-popup': true,
      AvatarCropper: true
    }
  }
})

describe('ChatSetting 群管理入口与群头像', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    routerMock.currentRoute.value = { name: '/message', query: {} }
    state.canManage = false
    groupStoreMock.isAdminOrLord.mockImplementation(() => state.canManage)
    groupStoreMock.loadGroupInfo.mockResolvedValue({ name: 'Test Group', avatar: 'mxc://old' })
    groupStoreMock.loadRoomMembers.mockResolvedValue(undefined)
    groupStoreMock.setRoomAvatar.mockResolvedValue(true)
    announcementStoreMock.announError = false
    announcementStoreMock.getGroupAnnouncementList.mockResolvedValue({ records: [], total: 0 })
  })

  it('非管理员点击群头像不打开选择器并提示无权限，资料不可编辑', async () => {
    const wrapper = mount(ChatSetting, mountOptions())
    await flushPromises()

    expect(wrapper.find('[data-testid="room-info"]').attributes('data-can-edit')).toBe('false')
    await wrapper.find('[data-testid="chat-setting-group-avatar"]').trigger('click')
    expect(avatarMock.openAvatarCropper).not.toHaveBeenCalled()
    expect(feedbackMock).toHaveBeenCalledWith('mobile_chat_setting.group_manage_no_permission', 'warning')
  })

  it('管理员上传群头像成功后立即调用 setRoomAvatar 并提示成功', async () => {
    state.canManage = true
    const wrapper = mount(ChatSetting, mountOptions())
    await flushPromises()

    expect(wrapper.find('[data-testid="room-info"]').attributes('data-can-edit')).toBe('true')
    await wrapper.find('[data-testid="chat-setting-group-avatar"]').trigger('click')
    expect(avatarMock.openAvatarCropper).toHaveBeenCalled()

    await avatarMock.onSuccess!('mxc://new')
    await flushPromises()
    expect(groupStoreMock.setRoomAvatar).toHaveBeenCalledWith('room-1', 'mxc://new')
    expect(feedbackMock).toHaveBeenCalledWith('mobile_chat_setting.group_avatar_updated', 'success')
  })

  it('群头像保存失败时提示失败', async () => {
    state.canManage = true
    groupStoreMock.setRoomAvatar.mockResolvedValue(false)
    mount(ChatSetting, mountOptions())
    await flushPromises()

    await avatarMock.onSuccess!('mxc://new')
    await flushPromises()
    expect(feedbackMock).toHaveBeenCalledWith('mobile_chat_setting.setting_failed', 'error')
  })

  it('单聊设置页备注回显读取好友 note，而不是 display_name 对应的 remark', async () => {
    const base = mountOptions()
    const wrapper = mount(ChatSetting, {
      ...base,
      global: {
        ...base.global,
        plugins: [
          createTestingPinia({
            createSpy: vi.fn,
            stubActions: true,
            initialState: {
              global: { currentSessionRoomId: 'room-1' },
              session: {
                sessionList: [
                  {
                    roomId: 'room-1',
                    name: 'Friend',
                    type: 0,
                    detailId: '@friend:matrix.test',
                    unreadCount: 0,
                    activeTime: 0
                  }
                ]
              },
              contacts: {
                contactsList: [{ userId: '@friend:matrix.test', remark: '显示名', note: '自由文本备注' }]
              }
            }
          })
        ]
      }
    })
    await flushPromises()
    expect(wrapper.find('[data-testid="room-info"]').attributes('data-initial-remark')).toBe('自由文本备注')
  })

  it('刷新设置页：按路由 roomId 恢复当前会话上下文并加载群资料（F-24）', async () => {
    routerMock.currentRoute.value = { name: 'mobileChatSetting', query: { roomId: 'room-1' } }
    const wrapper = mount(ChatSetting, mountOptions('', false))
    await flushPromises()

    expect(useGlobalStore().currentSessionRoomId).toBe('room-1')
    expect(useGlobalStore().currentSession?.type).toBe(1)
    expect(groupStoreMock.loadGroupInfo).toHaveBeenCalledWith('room-1')
    expect(announcementStoreMock.getGroupAnnouncementList).toHaveBeenCalledWith('room-1', 1, 10)
    expect(wrapper.exists()).toBe(true)
  })
})
