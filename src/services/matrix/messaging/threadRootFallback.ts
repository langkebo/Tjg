import { MatrixEvent } from '@/services/matrix/sdk'
import { matrixClientService } from '../MatrixClientService'
import type { ThreadDisplayMessage } from './threadTypes'
import { buildDisplayMessage } from './threadUtils'

/**
 * 刷新或深链直接进入线程页时，本地房间时间线为空导致根消息缺失。
 * 通过 SDK `fetchRoomEvent` 拉取根事件（按需解密）后构造展示模型。
 */
export async function loadThreadRootFallback(
  roomId: string,
  rootEventId: string
): Promise<ThreadDisplayMessage | null> {
  const client = matrixClientService.getClient()
  const room = client?.getRoom(roomId)
  if (!client || !room) return null
  try {
    const raw = await client.fetchRoomEvent(roomId, rootEventId)
    if (!raw) return null
    const event = new MatrixEvent(raw)
    await client.decryptEventIfNeeded(event)
    return buildDisplayMessage(room, event)
  } catch {
    return null
  }
}
