import { MsgEnum } from '@/enums'
import type { MessageType } from '@/stores/domains/chat/chat'
import { isLocalOrFailedMessage } from './contextMessageLocalActions'

/**
 * F-17：是否可进入就地编辑（与桌面 MessageActionBar 的 canInlineEdit 对齐）。
 * 仅自己已发送成功的普通文本消息、非阅后即焚、非历史只读模式。
 */
export function canEditMessage(item: MessageType, userId: string | undefined, isHistoryMode: boolean): boolean {
  return (
    !isHistoryMode &&
    item.message.type === MsgEnum.TEXT &&
    Boolean(item.message.body?.content) &&
    Boolean(userId) &&
    item.fromUser?.uid === userId &&
    !item.message.burnAfterRead &&
    !isLocalOrFailedMessage(item)
  )
}

/**
 * F-17：消息菜单的「编辑」入口工厂，桌面右键与移动端长按菜单共用。
 */
export function createEditMessageMenuItem(options: {
  label: () => string
  userId: string | undefined
  isHistoryMode: boolean
  onClick: (item: MessageType) => void
}): OPT.RightMenu {
  return {
    label: options.label,
    icon: 'edit',
    click: options.onClick,
    visible: (item: MessageType) => canEditMessage(item, options.userId, options.isHistoryMode)
  }
}
