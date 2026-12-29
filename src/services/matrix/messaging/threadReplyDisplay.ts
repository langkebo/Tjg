import { type MatrixClient, MatrixEvent, type Room } from '@/services/matrix/sdk'
import type { IContent, MessageContent, ThreadDisplayMessage, ThreadReplyResponse } from './threadTypes'
import { extractMediaMeta, isEncryptedPayload } from './threadUtils'

/**
 * E2EE 房间的服务端线程详情返回的是 megolm 密文（无明文 body），
 * 展示前需走 SDK 解密，否则线程页只能渲染出空白回复。
 */
export async function decryptThreadReply(
  client: MatrixClient | null | undefined,
  roomId: string,
  reply: ThreadReplyResponse
): Promise<ThreadReplyResponse> {
  if (!client) return reply
  const content = reply.content as IContent
  if (typeof content.algorithm !== 'string' || typeof content.ciphertext !== 'string') return reply
  try {
    const event = new MatrixEvent({
      event_id: reply.event_id,
      room_id: reply.room_id || roomId,
      sender: reply.sender,
      // 服务端详情返回的是原始密文载荷，事件类型必须声明为 m.room.encrypted，
      // 否则 SDK 的 shouldAttemptDecryption() 为 false，解密会被直接跳过。
      type: 'm.room.encrypted',
      content,
      origin_server_ts: reply.origin_server_ts
    })
    await client.decryptEventIfNeeded(event)
    return { ...reply, content: event.getContent() as IContent }
  } catch {
    return reply
  }
}

/** 把服务端线程回复归一化为端上展示消息。 */
export function buildDisplayMessageFromReply(room: Room | undefined, reply: ThreadReplyResponse): ThreadDisplayMessage {
  const content = reply.content as MessageContent
  const member = room?.getMember(reply.sender)
  const decryptionFailed = isEncryptedPayload(content)
  return {
    eventId: reply.event_id,
    sender: reply.sender,
    senderName: member?.name || reply.sender,
    avatarUrl: member?.getMxcAvatarUrl() || undefined,
    content: !decryptionFailed && typeof content.body === 'string' ? content.body : '',
    timestamp: reply.origin_server_ts,
    inReplyTo: reply.in_reply_to_event_id ?? undefined,
    ...extractMediaMeta(content),
    ...(decryptionFailed ? { decryptionFailed: true } : {})
  }
}
