import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createDmMock, getSessionListMock, goToChatRoomMock } = vi.hoisted(() => ({
  createDmMock: vi.fn(),
  getSessionListMock: vi.fn(),
  goToChatRoomMock: vi.fn()
}))

vi.mock('vant', () => ({ showToast: vi.fn(), showFailToast: vi.fn() }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/services/matrix', () => ({
  matrixDirectMessageService: { createDm: createDmMock },
  matrixRoomCreationService: { createGroupRoom: vi.fn() }
}))
vi.mock('@/stores/domains/chat/chat', () => ({
  useChatStore: () => ({ getSessionList: getSessionListMock })
}))
vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import { useMobileCreateDialogs } from '@/mobile/composables/useMobileCreateDialogs'

describe('useMobileCreateDialogs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    createDmMock.mockResolvedValue('!newdm:matrix.test')
    getSessionListMock.mockReturnValue(new Promise(() => {}))
  })

  it('单聊创建成功后不等待会话列表刷新，立即进入房间', async () => {
    const dialogs = useMobileCreateDialogs({
      maskHandler: { close: vi.fn() },
      goToChatRoom: goToChatRoomMock,
      goToAddContact: vi.fn()
    })
    dialogs.handleNewChat()
    dialogs.newChatUserId.value = '@friend:matrix.test'

    const result = await Promise.race([
      dialogs.beforeCloseNewChat('confirm'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 500))
    ])

    expect(result).toBe(true)
    expect(goToChatRoomMock).toHaveBeenCalledWith('!newdm:matrix.test')
    expect(dialogs.showNewChatDialog.value).toBe(false)
  })
})
