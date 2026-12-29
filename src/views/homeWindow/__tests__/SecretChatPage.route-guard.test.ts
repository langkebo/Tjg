import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import {
  isSecretChatUnlocked,
  resetSecretChatSessionForTest,
  unlockSecretChatSession
} from '@/stores/domains/settings/secretChatSession'
import { createI18nMock } from '~/tests/i18n-messages'
import SecretChatPage from '../SecretChatPage.vue'

vi.mock('vue-i18n', () => createI18nMock())

const mocks = vi.hoisted(() => ({
  isPrivateRoom: vi.fn((roomId: string) => roomId === '!private:server'),
  loadRegistry: vi.fn(async () => {}),
  unmark: vi.fn(async () => {}),
  getLastMessageByRoomId: vi.fn()
}))

vi.mock('pinia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pinia')>()
  return {
    ...actual,
    storeToRefs: () => ({
      sessionList: ref([{ roomId: '!private:server', name: 'Alice', avatar: '', text: 'hi', unreadCount: 0 }])
    })
  }
})

vi.mock('@/components/windows/ActionBar.vue', () => ({
  default: { name: 'ActionBar', template: '<div />' }
}))

vi.mock('@/stores/domains/chat/chat/session', () => ({
  useSessionStore: () => ({})
}))

vi.mock('@/stores/domains/chat/chat/message', () => ({
  useChatStore: () => ({ getLastMessageByRoomId: mocks.getLastMessageByRoomId })
}))

vi.mock('@/composables/secretChat/useSecretChatGate', () => ({
  openSecretChatUnlock: vi.fn()
}))

vi.mock('@/services/matrix/privateChat/privateRoomRegistry', () => ({
  isPrivateRoom: mocks.isPrivateRoom,
  loadPrivateRoomRegistry: mocks.loadRegistry,
  restoreRoomToNormal: mocks.unmark
}))

const Stub = (name: string) => defineComponent({ name, render: () => h('div', { 'data-stub': name }) })

/**
 * 真实 vue-router 实例（路由形状与 `src/router/routes/desktop.ts` 一致：`/message/:roomId?` 可选参数
 * 路由与 `/secretChat` 页面路由）。验证 D-58：`/message` 普通列表与 `/message/:roomId` 私密会话的
 * name 同为 `message`，离开判据必须按 roomId 参数区分，不能只比 name。
 */
function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', redirect: '/message' },
      { path: '/message/:roomId?', name: 'message', component: Stub('Message') },
      { path: '/settings', name: 'settings', component: Stub('Settings') },
      { path: '/secretChat', name: 'secretChat', component: SecretChatPage }
    ]
  })
}

const stubs = { EmptyState: { template: '<div data-testid="empty" />' } }

async function mountAtSecretChat() {
  const router = makeRouter()
  await router.push('/secretChat')
  await router.isReady()
  const wrapper = mount(RouterView, { global: { plugins: [router], stubs } })
  await flushPromises()
  return { router, wrapper }
}

describe('SecretChatPage 离开上锁（真实路由表，D-58）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetSecretChatSessionForTest()
    mocks.getLastMessageByRoomId.mockReturnValue(undefined)
  })

  afterEach(() => {
    resetSecretChatSessionForTest()
  })

  it('离开到普通列表 /message（同名路由无 roomId）必须上锁', async () => {
    unlockSecretChatSession()
    const { router, wrapper } = await mountAtSecretChat()

    await router.push('/message')
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('message')
    expect(router.currentRoute.value.params.roomId).toBeUndefined()
    expect(isSecretChatUnlocked()).toBe(false)
    wrapper.unmount()
  })

  it('进入具体会话 /message/:roomId 时不上锁（守卫放行）', async () => {
    unlockSecretChatSession()
    const { router, wrapper } = await mountAtSecretChat()

    await router.push('/message/!private%3Aserver')
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('message')
    expect(router.currentRoute.value.params.roomId).toBe('!private:server')
    expect(isSecretChatUnlocked()).toBe(true)
    wrapper.unmount()
  })

  // 注：`/secretChat → /settings` 等「非会话路由」上锁由组件单测（SecretChatPage.test.ts）覆盖；
  // 本文件聚焦真实路由表的 name/params 形状（D-58 回归点）。
})
