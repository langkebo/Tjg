import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, ref } from 'vue'

const chatState = vi.hoisted(() => ({
  getSessionList: vi.fn<() => Promise<unknown>>(),
  sessionList: [] as Array<{ roomId: string }>
}))
const syncHandlers = vi.hoisted(() => new Map<string, (payload?: { state?: string }) => void>())
const matrixOn = vi.hoisted(() =>
  vi.fn((event: string, handler: (payload?: { state?: string }) => void) => {
    syncHandlers.set(event, handler)
  })
)
const matrixOff = vi.hoisted(() =>
  vi.fn((event: string) => {
    syncHandlers.delete(event)
  })
)

vi.mock('vant', () => ({ showConfirmDialog: vi.fn(), showLoadingToast: vi.fn(), closeToast: vi.fn() }))
vi.mock('@/composables/secretChat/usePrivateRoomActions', () => ({
  usePrivateRoomActions: () => ({ togglePrivateRoom: vi.fn(async () => true), isRoomPrivate: vi.fn(() => false) })
}))
vi.mock('@/composables/chat/useMessage', () => ({ useMessage: () => ({ handleMsgDelete: vi.fn() }) }))
vi.mock('@/stores/domains/chat/chat', () => ({
  useChatStore: () => ({
    getSessionList: chatState.getSessionList,
    get sessionList() {
      return chatState.sessionList
    },
    updateSession: vi.fn(),
    updateTotalUnreadCount: vi.fn()
  })
}))
vi.mock('@/stores/domains/chat/archive', () => ({
  useChatArchiveStore: () => ({ isArchived: vi.fn(() => false), setArchived: vi.fn(async () => true) })
}))
vi.mock('@/composables/common/useWindowSessionReady', () => ({
  useWindowSessionReady: () => ({ ensureSessionReady: vi.fn(async () => 'ready') })
}))
vi.mock('@/services/matrix/auth/SessionOrchestrator', () => ({
  sessionOrchestrator: { waitSyncPrepared: vi.fn(async () => {}) }
}))
vi.mock('@/services/matrix/notifications/MatrixRoomNotificationService', () => ({
  matrixRoomNotificationService: { setRoomNotification: vi.fn(async () => {}) }
}))
vi.mock('@/stores/domains/chat/contacts', () => ({ useContactStore: () => ({ getContactList: vi.fn() }) }))
vi.mock('@/stores/domains/widget/global', () => ({ useGlobalStore: () => ({ updateGlobalUnreadCount: vi.fn() }) }))
vi.mock('@/services/matrix/auth/MatrixSessionService', () => ({ matrixSessionService: {} }))
vi.mock('@/services/matrix/MatrixClientService', () => ({
  matrixClientService: { on: matrixOn, off: matrixOff }
}))
vi.mock('@/services/matrix/messaging/MatrixReceiptService', () => ({ matrixReceiptService: {} }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/composables/common/useActionFeedback', () => ({ useActionFeedback: () => ({ showFeedback: vi.fn() }) }))
vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn() })
}))

import { useMobileMessageActions } from '../useMobileMessageActions'

describe('useMobileMessageActions · 冷启动会话刷新', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    chatState.sessionList = []
    chatState.getSessionList.mockReset()
    chatState.getSessionList.mockImplementation(async () => {
      // 首次拉取早于 SlidingSync 房间落库，返回空；补刷时房间已就绪
      if (chatState.getSessionList.mock.calls.length >= 2) {
        chatState.sessionList = [{ roomId: '!room:test' }]
      }
      return {}
    })
    syncHandlers.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('首次拉取为空时安排尾部补刷，SYNCING 不被节流丢弃', async () => {
    const Root = defineComponent({
      setup() {
        useMobileMessageActions({ maskHandler: { close: vi.fn() }, currentLongPressItem: ref(null) })
        return () => h('div')
      }
    })
    const el = document.createElement('div')
    document.body.appendChild(el)
    const app = createApp(Root)
    app.mount(el)
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()

    expect(chatState.getSessionList).toHaveBeenCalledTimes(1)

    syncHandlers.get('sync')?.({ state: 'PREPARED' })
    syncHandlers.get('sync')?.({ state: 'SYNCING' })
    expect(chatState.getSessionList).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3000)
    expect(chatState.getSessionList).toHaveBeenCalledTimes(2)
    expect(chatState.sessionList).toHaveLength(1)

    app.unmount()
    el.remove()
  })
})
