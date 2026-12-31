import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MsgEnum } from '@/enums'
import type { MessageType } from '@/stores/domains/chat/chat/types'

const {
  shouldNotifyMessageMock,
  getConfigMock,
  canSendSystemNotificationMock,
  buildNotificationDisplayMock,
  isAppBackgroundedMock,
  sendNotificationMock,
  getRoomMock,
  isPrivateRoomMock,
  playMessageSoundMock
} = vi.hoisted(() => ({
  shouldNotifyMessageMock: vi.fn(() => true),
  getConfigMock: vi.fn(() => ({ enableDesktop: true, showSender: true })),
  canSendSystemNotificationMock: vi.fn().mockResolvedValue(true),
  buildNotificationDisplayMock: vi.fn((title: string, body: string) => ({ title, body })),
  isAppBackgroundedMock: vi.fn(() => false),
  sendNotificationMock: vi.fn(),
  getRoomMock: vi.fn((roomId: string) => ({ name: roomId === '!room-2:test' ? '群聊二' : '当前群' })),
  isPrivateRoomMock: vi.fn(() => false),
  playMessageSoundMock: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@tauri-apps/plugin-notification', () => ({
  sendNotification: sendNotificationMock
}))
vi.mock('@/composables/common/useMessageSound', () => ({
  playMessageSound: playMessageSoundMock,
  useMessageSound: () => ({ playMessageSound: playMessageSoundMock })
}))
vi.mock('@/services/i18n', () => ({
  useI18nGlobal: () => ({ t: (key: string) => key })
}))
vi.mock('@/services/matrix/notifications/MatrixNotificationService', () => ({
  matrixNotificationService: {
    shouldNotifyMessage: shouldNotifyMessageMock,
    getConfig: getConfigMock,
    canSendSystemNotification: canSendSystemNotificationMock,
    buildNotificationDisplay: buildNotificationDisplayMock
  }
}))
vi.mock('@/services/matrix/MatrixClientService', () => ({
  matrixClientService: {
    getClient: () => ({ getRoom: getRoomMock })
  }
}))
vi.mock('@/utils/appForegroundState', () => ({
  isAppBackgrounded: isAppBackgroundedMock
}))
vi.mock('@/utils/notificationTapRegistry', () => ({
  registerNotificationRoom: vi.fn(() => 1)
}))
vi.mock('@/services/matrix/privateChat/privateRoomRegistry', () => ({
  isPrivateRoom: isPrivateRoomMock
}))

import {
  dispatchNewMessageNotification,
  resetNotificationDedupeForTesting
} from '@/stores/domains/chat/chat/messageNotificationDispatch'
import { useInAppMessageNoticeStore } from '@/stores/domains/chat/inAppMessageNotice'

function buildMessage(overrides: Partial<MessageType> = {}): MessageType {
  return {
    clientKey: '$m1',
    message: {
      id: '$m1',
      roomId: '!room-2:test',
      sendTime: Date.now(),
      type: MsgEnum.TEXT,
      body: { body: 'hello' }
    },
    fromUser: { uid: '@alice:test', username: 'Alice', avatar: '' },
    ...overrides
  } as MessageType
}

describe('dispatchNewMessageNotification 应用内提示条 (G4 / D-08)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetNotificationDedupeForTesting()
    vi.clearAllMocks()
    shouldNotifyMessageMock.mockReturnValue(true)
    getConfigMock.mockReturnValue({ enableDesktop: true, showSender: true })
    canSendSystemNotificationMock.mockResolvedValue(true)
    isAppBackgroundedMock.mockReturnValue(false)
    isPrivateRoomMock.mockReturnValue(false)
    playMessageSoundMock.mockClear()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  })

  it('前台聚焦但不在来源会话时弹出应用内提示条', () => {
    const store = useInAppMessageNoticeStore()
    dispatchNewMessageNotification({
      msg: buildMessage(),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: true,
      targetRoomId: '!room-1:test'
    })

    expect(store.notices).toHaveLength(1)
    expect(store.notices[0]).toMatchObject({
      roomId: '!room-2:test',
      messageId: '$m1',
      roomName: '群聊二',
      senderName: 'Alice',
      preview: 'hello'
    })
  })

  it('同一消息重复重放（如刷新重放历史时间线）不重复弹应用内提示条', () => {
    const store = useInAppMessageNoticeStore()
    const params = {
      msg: buildMessage(),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: true,
      targetRoomId: '!room-1:test'
    }
    dispatchNewMessageNotification(params)
    dispatchNewMessageNotification(params)

    expect(store.notices).toHaveLength(1)
  })

  it('正在查看来源会话时不弹应用内提示条', () => {
    const store = useInAppMessageNoticeStore()
    dispatchNewMessageNotification({
      msg: buildMessage(),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: true,
      targetRoomId: '!room-2:test'
    })
    expect(store.notices).toHaveLength(0)
  })

  it('自己发送的消息不弹应用内提示条', () => {
    const store = useInAppMessageNoticeStore()
    dispatchNewMessageNotification({
      msg: buildMessage({ fromUser: { uid: '@me:test', username: 'Me', avatar: '' } }),
      currentUserId: '@me:test',
      cacheUserName: 'Me',
      isActiveChatView: false,
      targetRoomId: '!room-1:test'
    })
    expect(store.notices).toHaveLength(0)
  })

  it('私密房消息不弹应用内提示条也不发系统通知', () => {
    isPrivateRoomMock.mockReturnValue(true)
    const store = useInAppMessageNoticeStore()
    dispatchNewMessageNotification({
      msg: buildMessage(),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: false,
      targetRoomId: '!room-1:test'
    })
    expect(store.notices).toHaveLength(0)
    expect(sendNotificationMock).not.toHaveBeenCalled()
  })

  it('应用处于后台（由系统通知接管）时不弹应用内提示条', () => {
    isAppBackgroundedMock.mockReturnValue(true)
    const store = useInAppMessageNoticeStore()
    dispatchNewMessageNotification({
      msg: buildMessage(),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: false,
      targetRoomId: '!room-1:test'
    })
    expect(store.notices).toHaveLength(0)
  })
})

describe('dispatchNewMessageNotification 消息提示音', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetNotificationDedupeForTesting()
    vi.clearAllMocks()
    shouldNotifyMessageMock.mockReturnValue(true)
    getConfigMock.mockReturnValue({ enableDesktop: true, showSender: true })
    canSendSystemNotificationMock.mockResolvedValue(true)
    isAppBackgroundedMock.mockReturnValue(false)
    isPrivateRoomMock.mockReturnValue(false)
    playMessageSoundMock.mockClear()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  })

  it('收到他人消息且未在查看该会话时播放提示音', () => {
    dispatchNewMessageNotification({
      msg: buildMessage(),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: true,
      targetRoomId: '!room-1:test'
    })
    expect(playMessageSoundMock).toHaveBeenCalledTimes(1)
  })

  it('正在前台查看来源会话时仍播放提示音', () => {
    dispatchNewMessageNotification({
      msg: buildMessage(),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: true,
      targetRoomId: '!room-2:test'
    })
    expect(playMessageSoundMock).toHaveBeenCalledTimes(1)
  })

  it('自己发送的消息不播放提示音', () => {
    dispatchNewMessageNotification({
      msg: buildMessage({ fromUser: { uid: '@me:test', username: 'Me', avatar: '' } }),
      currentUserId: '@me:test',
      cacheUserName: 'Me',
      isActiveChatView: false,
      targetRoomId: '!room-1:test'
    })
    expect(playMessageSoundMock).not.toHaveBeenCalled()
  })

  it('静音房间不播放提示音', () => {
    dispatchNewMessageNotification({
      msg: buildMessage(),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: false,
      targetRoomId: '!room-1:test',
      isRoomMuted: true
    })
    expect(playMessageSoundMock).not.toHaveBeenCalled()
  })

  it('勿扰窗口生效时不播放提示音', () => {
    shouldNotifyMessageMock.mockReturnValue(false)
    dispatchNewMessageNotification({
      msg: buildMessage(),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: false,
      targetRoomId: '!room-1:test'
    })
    expect(playMessageSoundMock).not.toHaveBeenCalled()
  })

  it('加密占位消息不播放提示音，待解密回填后再响', () => {
    dispatchNewMessageNotification({
      msg: buildMessage({ message: { ...buildMessage().message, body: {} } }),
      currentUserId: '@me:test',
      cacheUserName: 'Alice',
      isActiveChatView: false,
      targetRoomId: '!room-1:test'
    })
    expect(playMessageSoundMock).not.toHaveBeenCalled()
  })
})
