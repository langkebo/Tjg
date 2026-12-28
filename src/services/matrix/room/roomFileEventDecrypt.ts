import type { MatrixClient } from '@/services/matrix/sdk'
import { MatrixEvent } from '@/services/matrix/sdk'
import { unknownToObject } from '@/utils/typeGuard'

async function decryptChunkEvent(client: MatrixClient, roomId: string, item: unknown): Promise<unknown> {
  const raw = unknownToObject(item)
  if (raw?.type !== 'm.room.encrypted') return item
  try {
    const eventRoomId = typeof raw.room_id === 'string' ? raw.room_id : roomId
    const event = new MatrixEvent({ ...raw, room_id: eventRoomId })
    await client.decryptEventIfNeeded(event)
    return {
      event_id: event.getId(),
      sender: event.getSender(),
      origin_server_ts: event.getTs(),
      type: event.getType(),
      content: event.getContent()
    }
  } catch {
    return item
  }
}

/**
 * F-21：解密 `/messages` 分页里的 `m.room.encrypted` 事件，产出归一化器可读的明文事件结构。
 *
 * E2EE 房间的附件消息在原始分页里只有 `m.room.encrypted`，不解密就看不到
 * `m.image` / `m.file`；无加密能力或单条解密失败时保留原事件（归一化阶段自然忽略）。
 */
export async function decryptRoomFilePage(client: MatrixClient, roomId: string, raw: unknown): Promise<unknown> {
  const record = unknownToObject(raw)
  if (!record || !Array.isArray(record.chunk)) return raw
  const crypto = typeof client.getCrypto === 'function' ? client.getCrypto() : null
  if (!crypto || typeof client.decryptEventIfNeeded !== 'function') return raw
  const chunk = await Promise.all(record.chunk.map((item) => decryptChunkEvent(client, roomId, item)))
  return { ...record, chunk }
}
