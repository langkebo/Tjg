import { MsgEnum, RoomTypeEnum } from '@/enums'
import { isPrivateRoom } from '@/services/matrix/privateChat/privateRoomRegistry'
import { matrixRoomQueryService } from '@/services/matrix/room/QueryService'
import { matrixRoomRealtimeService } from '@/services/matrix/room/RealtimeService'
import { createLogger } from '@/utils/Logger'
import { isNonUnreadMessageType, resolveNextUnreadCount } from './messageUnreadPolicy'
import type { SessionItem } from './session'
import { resolveSessionPreviewText } from './sessionPreviewText'
import type { MessageType } from './types'

const logger = createLogger('ChatMessageMutations')

export interface PushSessionStateArgs {
  msg: MessageType
  existedMsg: unknown
  isActiveChatView: boolean
  targetRoomId?: string | undefined
  userStore: { userInfo?: { uid?: string } | undefined }
  groupStore: { getUserInfo: (uid: string) => { name?: string } | null | undefined }
  sessionStore: {
    getSession: (roomId: string) => SessionItem | undefined
    updateSession: (roomId: string, data: Partial<SessionItem>) => void
    addSession: (session: SessionItem) => void
    setUnreadCount: (roomId: string, count: number, data?: Partial<SessionItem>) => void
  }
}

/** 新消息写入后同步会话摘要/未读/新会话补建，返回命中的会话条目。 */
export async function applyPushSessionState(args: PushSessionStateArgs): Promise<SessionItem | undefined> {
  const { msg, existedMsg, isActiveChatView, targetRoomId, userStore, groupStore, sessionStore } = args
  const uid = msg.fromUser?.uid ?? ''
  const cacheUser = groupStore.getUserInfo(uid)
  const session = sessionStore.getSession(msg.message.roomId)
  if (session) {
    const lastMsgUserName = cacheUser?.name
    const formattedText =
      msg.message.type === MsgEnum.RECALL
        ? session.type === RoomTypeEnum.GROUP
          ? `${lastMsgUserName}:撤回了一条消息`
          : msg.fromUser?.uid === userStore.userInfo?.uid
            ? '你撤回了一条消息'
            : '对方撤回了一条消息'
        : msg.message.body?.content || msg.message.body?.body || ''

    const updateData: Partial<SessionItem> = {
      text: resolveSessionPreviewText(msg.message.roomId, formattedText),
      activeTime: Date.now()
    }

    const isSelfMessage = msg.fromUser?.uid === userStore.userInfo?.uid
    const isCountableMessage = !existedMsg && !isNonUnreadMessageType(msg.message.type)
    const shouldIncreaseUnread =
      isCountableMessage && !isSelfMessage && (!isActiveChatView || msg.message.roomId !== targetRoomId)

    if (shouldIncreaseUnread) {
      const nextUnread = resolveNextUnreadCount(msg.message.roomId, session.unreadCount || 0, 1)
      // 未读数与摘要/活跃时间一次原子写入：拆成 setUnreadCount + updateSession 会让同一条
      // 消息对 sessionList / sessionMap 各触发两轮失效，订阅会话列表的 computed 白算一次。
      // 未读账本仍由 setUnreadCount 统一记账。
      sessionStore.setUnreadCount(msg.message.roomId, nextUnread, updateData)
      logger.debug('增加未读数:', msg.message.roomId, nextUnread)
    } else {
      sessionStore.updateSession(msg.message.roomId, updateData)
    }
    return session
  }

  try {
    // 私密房不得被「新会话补建」加回共享 sessionList（D-56）：私密房不在 sessionList 是
    // 有意为之（普通列表按 isPrivateRoom 过滤），补建会绕过过滤泄漏房间名/摘要。
    if (isPrivateRoom(msg.message.roomId)) return undefined
    const room = await matrixRoomQueryService.getRoom(msg.message.roomId, false)
    if (room) {
      // 复用 convertRoomToSession：其会为 SINGLE 房间填充 detailId/account（对方 MXID），
      // 保证下游按 counterpart 的会话去重（useSessionListState dmSeen）能正确合并同一联系人的
      // 多个历史 DM 房间，避免消息列表出现重复成员。unreadCount/activeTime 按新会话语义覆盖。
      const newSession = {
        ...matrixRoomRealtimeService.convertRoomToSession(room),
        unreadCount: 0,
        activeTime: Date.now()
      }
      sessionStore.addSession(newSession)
      const isSelfMessage = msg.fromUser?.uid === userStore.userInfo?.uid
      const isCountableMessage = !existedMsg && !isNonUnreadMessageType(msg.message.type)
      const shouldIncreaseUnread =
        isCountableMessage && !isSelfMessage && (!isActiveChatView || msg.message.roomId !== targetRoomId)
      if (shouldIncreaseUnread) {
        sessionStore.setUnreadCount(msg.message.roomId, resolveNextUnreadCount(msg.message.roomId, 0, 1))
      }
    }
  } catch (err) {
    logger.error('新会话补建失败:', msg.message.roomId, err)
  }
  return undefined
}
