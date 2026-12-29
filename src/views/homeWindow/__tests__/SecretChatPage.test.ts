import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { createI18nMock } from '~/tests/i18n-messages'
import SecretChatPage from '../SecretChatPage.vue'

vi.mock('vue-i18n', () => createI18nMock())

const mocks = vi.hoisted(() => ({
  push: vi.fn(async () => {}),
  back: vi.fn(),
  replace: vi.fn(async () => {}),
  openUnlock: vi.fn(),
  isPrivateRoom: vi.fn(),
  loadRegistry: vi.fn(async () => {}),
  unmark: vi.fn(async () => {}),
  getLastMessageByRoomId: vi.fn(),
  // 运行期会被替换成真正的 ref（见 beforeEach），这里只占位
  sessionList: null as unknown,
  leaveGuard: undefined as undefined | ((to: { name?: string; params?: Record<string, unknown> }) => void)
}))

// storeToRefs 直接返回可控 ref，避免拉真 pinia store
vi.mock('pinia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pinia')>()
  return {
    ...actual,
    storeToRefs: () => ({ sessionList: mocks.sessionList })
  }
})

vi.mock('@/components/windows/ActionBar.vue', () => ({
  default: { name: 'ActionBar', template: '<div />' }
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push, back: mocks.back, replace: mocks.replace }),
  onBeforeRouteLeave: (cb: (to: { name?: string; params?: Record<string, unknown> }) => void) => {
    mocks.leaveGuard = cb
  }
}))

vi.mock('@/stores/domains/chat/chat/session', () => ({
  useSessionStore: () => ({})
}))

// 私密会话预览由聊天消息 store 的最新消息派生（D-54），默认无消息时回退 session.text
vi.mock('@/stores/domains/chat/chat/message', () => ({
  useChatStore: () => ({ getLastMessageByRoomId: mocks.getLastMessageByRoomId })
}))

vi.mock('@/composables/secretChat/useSecretChatGate', () => ({
  openSecretChatUnlock: mocks.openUnlock
}))

vi.mock('@/services/matrix/privateChat/privateRoomRegistry', () => ({
  isPrivateRoom: mocks.isPrivateRoom,
  loadPrivateRoomRegistry: mocks.loadRegistry,
  restoreRoomToNormal: mocks.unmark
}))

import {
  isSecretChatUnlocked,
  lockSecretChatSession,
  resetSecretChatSessionForTest,
  unlockSecretChatSession
} from '@/stores/domains/settings/secretChatSession'

const PRIVATE_ROOM = '!private:server'
const NORMAL_ROOM = '!normal:server'

const makeSession = (roomId: string, name: string, unreadCount = 0, text = 'hi') =>
  ({ roomId, name, avatar: '', text, unreadCount }) as never

const mountPage = () =>
  mount(SecretChatPage, {
    global: {
      stubs: { EmptyState: { template: '<div data-testid="empty" />' } }
    }
  })

describe('SecretChatPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetSecretChatSessionForTest()
    mocks.leaveGuard = undefined
    mocks.sessionList = ref([makeSession(PRIVATE_ROOM, 'Alice'), makeSession(NORMAL_ROOM, 'Bob')])
    mocks.isPrivateRoom.mockImplementation((roomId: string) => roomId === PRIVATE_ROOM)
    mocks.getLastMessageByRoomId.mockReturnValue(undefined)
  })

  afterEach(() => {
    resetSecretChatSessionForTest()
  })

  it('锁定态渲染锁定视图，且完全不泄漏会话名', async () => {
    const wrapper = mountPage()
    await nextTick()

    expect(wrapper.find('[data-testid="secret-chat-locked"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Alice')
    expect(wrapper.text()).not.toContain('Bob')
    expect(wrapper.findAll('.session-item')).toHaveLength(0)
  })

  it('未解锁时 hiddenSessions 恒为空（模板被改坏也不泄漏）', async () => {
    const wrapper = mountPage()
    await nextTick()

    const vm = wrapper.vm as unknown as { hiddenSessions: unknown[] }
    expect(vm.hiddenSessions).toEqual([])
  })

  it('解锁后只展示私密会话，普通会话不出现', async () => {
    unlockSecretChatSession()
    const wrapper = mountPage()
    await nextTick()

    expect(wrapper.find('[data-testid="secret-chat-locked"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Alice')
    expect(wrapper.text()).not.toContain('Bob')
  })

  it('解锁态预览按最新消息实时派生：共享 session.text 为空也能显示最新私密消息（D-54）', async () => {
    unlockSecretChatSession()
    mocks.sessionList = ref([makeSession(PRIVATE_ROOM, 'Alice', 0, '')])
    mocks.getLastMessageByRoomId.mockReturnValue({
      message: { body: { content: '最新私密消息' } }
    })
    const wrapper = mountPage()
    await nextTick()

    expect(wrapper.find('.session-preview').text()).toBe('最新私密消息')
  })

  it('页面停留期间被上锁（自动锁）→ 立刻切锁定态，会话名从 DOM 消失', async () => {
    unlockSecretChatSession()
    const wrapper = mountPage()
    await nextTick()
    expect(wrapper.text()).toContain('Alice')

    lockSecretChatSession('测试触发自动锁')
    await nextTick()

    expect(wrapper.find('[data-testid="secret-chat-locked"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Alice')
  })

  it('关闭页面即上锁（默认策略）', async () => {
    unlockSecretChatSession()
    const wrapper = mountPage()
    await nextTick()

    const vm = wrapper.vm as unknown as { handleClose: () => void }
    vm.handleClose()

    expect(isSecretChatUnlocked()).toBe(false)
    expect(mocks.back).toHaveBeenCalled()
  })

  it('离开本页即上锁，但进入私密会话本身不上锁', async () => {
    unlockSecretChatSession()
    mountPage()
    await nextTick()

    expect(mocks.leaveGuard).toBeTypeOf('function')
    // 进入私密会话（/message/:roomId）：仍保持解锁，否则聊天页门禁会把刚解锁的会话拦下
    mocks.leaveGuard?.({ name: 'message', params: { roomId: PRIVATE_ROOM } })
    expect(isSecretChatUnlocked()).toBe(true)

    mocks.leaveGuard?.({ name: 'settings' })
    expect(isSecretChatUnlocked()).toBe(false)
  })

  it('离开到普通会话列表 /message（同名路由但无 roomId）必须上锁（D-58）', async () => {
    unlockSecretChatSession()
    mountPage()
    await nextTick()

    expect(mocks.leaveGuard).toBeTypeOf('function')
    // 回归：`/message/:roomId?` 可选参数路由，普通列表 `/message` 的 name 同为 `message`
    mocks.leaveGuard?.({ name: 'message' })
    expect(isSecretChatUnlocked()).toBe(false)

    // 空 roomId 同样不是「进入私密会话」
    unlockSecretChatSession()
    mocks.leaveGuard?.({ name: 'message', params: { roomId: '' } })
    expect(isSecretChatUnlocked()).toBe(false)
  })

  it('进入私密会话的实际跳转与离开判据一致（openSession → isSessionRoute 放行）', async () => {
    unlockSecretChatSession()
    const wrapper = mountPage()
    await nextTick()

    await wrapper.find('.session-item').trigger('click')
    const pushed = (mocks.push.mock.calls.at(-1) as unknown[] | undefined)?.[0] as
      | { name?: string; params?: Record<string, unknown> }
      | undefined
    expect(pushed).toMatchObject({ name: 'message', params: { roomId: PRIVATE_ROOM } })
    if (!pushed?.name) throw new Error('openSession 未推入命名路由')

    // 用 openSession 实际推入的路由喂给离开守卫：必须按「进入私密会话」放行
    mocks.leaveGuard?.(
      pushed.params === undefined ? { name: pushed.name } : { name: pushed.name, params: pushed.params }
    )
    expect(isSecretChatUnlocked()).toBe(true)
  })
})
