import { MatrixRelType } from '@/common/matrixConstants'
import type { MatrixEvent, Room } from '@/services/matrix/sdk'
import { collectChildEvents } from './relationEventSource'

/**
 * F-18：合并 SDK Thread 事件与关系容器子事件，去重、跳过根事件并按时间升序返回。
 *
 * 已建立的 SDK Thread 未必实时包含刚发出的回复（本地回显 / 关系容器已更新但
 * Thread.events 滞后），只读其一会让回复计数停在旧值。
 */
export function mergeThreadReplyEvents(
  room: Room,
  threadRootId: string,
  sdkThreadEvents: ReadonlyArray<MatrixEvent>
): MatrixEvent[] {
  const byId = new Map<string, MatrixEvent>()
  const candidates = [...sdkThreadEvents, ...collectChildEvents(room, threadRootId, MatrixRelType.THREAD)]
  for (const event of candidates) {
    const eventId = event.getId()
    if (!eventId || eventId === threadRootId || byId.has(eventId)) continue
    byId.set(eventId, event)
  }
  return [...byId.values()].sort((a, b) => a.getTs() - b.getTs())
}
