/** 转发对话框 payload：单条时 eventId 生效，多条时由 eventIds 描述 */
export type MobileMenuForwardPayload = {
  eventId: string
  roomId: string
  eventIds: string[]
}

type CheckableMessage = {
  isCheck?: boolean
  message: { id?: string; roomId?: string }
}

/**
 * F-17：把长按菜单「转发」勾选的消息解析为移动端转发对话框载荷。
 *
 * 复用桌面 handleForward 写入的多选态（`isCheck`），单条消息也保持
 * `eventIds: []` 以兼容 MobileBatchToolbar 的单条链路约定。
 */
export function resolveMobileMenuForwardPayload(
  messages: ReadonlyArray<CheckableMessage>,
  fallbackRoomId: string
): MobileMenuForwardPayload | null {
  const selected = messages.filter((msg) => msg.isCheck === true)
  const first = selected[0]
  if (!first) return null
  const eventIds = selected.map((msg) => msg.message.id).filter((id): id is string => Boolean(id))
  const roomId = first.message.roomId || fallbackRoomId
  if (!roomId || eventIds.length === 0) return null
  return {
    eventId: eventIds[0],
    roomId,
    eventIds: eventIds.length > 1 ? eventIds : []
  }
}

type MenuForwardStore = {
  chatMessageList: ReadonlyArray<CheckableMessage>
  setMsgMultiChoose: (flag: boolean) => void
  clearMsgCheck: () => void
}

/**
 * F-17：处理桌面 handleForward 发出的 MSG_MULTI_CHOOSE(open-forward) 事件。
 * 无论单条还是历史多选，都先退出多选态避免底部残留批量工具栏，再返回转发载荷。
 */
export function handleMobileMenuForwardRequest(
  store: MenuForwardStore,
  payload: { action?: string } | undefined,
  fallbackRoomId: string
): MobileMenuForwardPayload | null {
  if (payload?.action !== 'open-forward') return null
  const forwardPayload = resolveMobileMenuForwardPayload(store.chatMessageList, fallbackRoomId)
  store.setMsgMultiChoose(false)
  store.clearMsgCheck()
  return forwardPayload
}
