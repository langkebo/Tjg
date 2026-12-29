import type { MatrixClient, MatrixEvent } from '@/services/matrix/sdk'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('MatrixMessage')

/** 本地临时事件 ID 与远程事件 ID 的映射，以及待发事件取消。 */
export class MessageEventIdRegistry {
  private localToRemoteEventIdMap: Map<string, string> = new Map()

  /** 判断事件 ID 是否为离线/待发送阶段生成的本地临时 ID（以 `local-` 为前缀）。 */
  isLocalEventId(eventId: string): boolean {
    return eventId.startsWith('local-')
  }

  /** 按本地临时事件 ID 查询已登记的服务端远程事件 ID，未登记时返回 undefined。 */
  getRemoteEventId(localEventId: string): string | undefined {
    return this.localToRemoteEventIdMap.get(localEventId)
  }

  /** 将事件 ID 统一解析为远程 ID：本地临时 ID 若已登记映射则替换为远程 ID，否则原样返回。 */
  resolveEventId(eventId: string): string {
    if (this.isLocalEventId(eventId)) {
      return this.getRemoteEventId(eventId) ?? eventId
    }
    return eventId
  }

  /** 登记本地临时事件 ID 到服务端远程事件 ID 的映射；非本地 ID 会被忽略。 */
  registerSentMessage(localEventId: string, remoteEventId: string): void {
    if (this.isLocalEventId(localEventId)) {
      this.localToRemoteEventIdMap.set(localEventId, remoteEventId)
      logger.info(`[MatrixMessage] 已注册本地→远程事件 ID 映射: ${localEventId} -> ${remoteEventId}`)
    }
  }

  /**
   * 取消仍在 SDK 发送队列中的本地失败消息。
   * SDK 对失败事件会保留 pending 队列并阻塞后续发送，本地删除时需同步取消，
   * 按事务 ID（`tx-<msgId>`）或本地回显事件 ID 匹配。
   */
  cancelPendingLocalEvent(client: MatrixClient, roomId: string, msgId: string): boolean {
    const room = client.getRoom(roomId)
    if (!room || typeof room.getPendingEvents !== 'function') return false

    let pending: MatrixEvent[] = []
    try {
      pending = room.getPendingEvents()
    } catch (err) {
      logger.warn(`[MatrixMessage] 读取待发事件失败: ${roomId} ${String(err)}`)
      return false
    }

    const txnId = `tx-${msgId}`
    const matched = pending.filter((event) => {
      if (event.getTxnId?.() === txnId) return true
      const eventId = event.getId()
      return eventId === `~${roomId}:${txnId}` || eventId?.endsWith(`:${msgId}`) === true
    })

    for (const event of matched) {
      try {
        client.cancelPendingEvent(event)
      } catch (err) {
        logger.warn(`[MatrixMessage] 取消待发事件失败: ${event.getId() ?? ''} ${String(err)}`)
      }
    }
    if (matched.length > 0) {
      logger.info(`[MatrixMessage] 已取消 ${matched.length} 条待发本地消息: ${msgId}`)
    }
    return matched.length > 0
  }
}
