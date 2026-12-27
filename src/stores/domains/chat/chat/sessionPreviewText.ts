import { isPrivateRoom } from '@/services/matrix/privateChat/privateRoomRegistry'

/**
 * 解析写入共享会话列表 `session.text` 的摘要文本（D-54）。
 *
 * 私密房间的摘要只在解锁后的私密聊天页按最新消息实时派生（`useSecretChatSessions`），
 * 不写入共享 session.text：锁定/未配置密码时收到消息也不会把明文摘要泄漏到会话列表。
 */
export const resolveSessionPreviewText = (roomId: string, text: string): string => (isPrivateRoom(roomId) ? '' : text)
