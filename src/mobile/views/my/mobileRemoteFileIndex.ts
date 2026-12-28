import { matrixRoomTimelineService } from '@/services/matrix/room/TimelineService'
import type { RoomFileEntry } from '@/services/matrix/room/timelineFileOutcomes'
import type { IndexedMobileFile } from './mobileFileIndex'

const REMOTE_KIND_TO_TYPE: Record<RoomFileEntry['kind'], string> = {
  image: 'image',
  video: 'video',
  audio: 'audio',
  file: 'document'
}

const ROOM_SCAN_LIMIT = 50
const MAX_ROOMS = 40
const CONCURRENCY = 4

type RoomEntries = {
  roomId: string
  files: RoomFileEntry[]
}

/** 把单个房间的 `/messages` 文件条目映射为移动端统一文件模型 */
export function mapRoomFileEntries(entries: ReadonlyArray<RoomEntries>): IndexedMobileFile[] {
  const seen = new Set<string>()
  const result: IndexedMobileFile[] = []
  for (const { roomId, files } of entries) {
    for (const file of files) {
      if (!file.eventId || seen.has(file.eventId)) continue
      seen.add(file.eventId)
      result.push({
        id: file.eventId,
        name: file.name || file.eventId,
        type: REMOTE_KIND_TO_TYPE[file.kind],
        size: file.size ?? 0,
        time: file.timestamp ?? 0,
        mxcUrl: file.url,
        roomId
      })
    }
  }
  return result.sort((a, b) => b.time - a.time)
}

/**
 * F-21：按会话扫描服务端 `/messages` 获取附件（复用房间时间线服务层 `getRoomFiles`）。
 *
 * 移动端冷启动时内存中只有会话列表、没有各房间消息，单纯遍历
 * `chatMessageListByRoomId` 仍会得到空列表；这里对会话按批并发拉取首屏文件页，
 * 单房间失败或服务端不支持过滤查询时跳过该房间，不影响其余房间。
 */
export async function loadMobileRemoteFiles(
  roomIds: ReadonlyArray<string>,
  options?: { limit?: number; maxRooms?: number }
): Promise<IndexedMobileFile[]> {
  const uniqueRoomIds = [...new Set(roomIds.filter(Boolean))].slice(0, options?.maxRooms ?? MAX_ROOMS)
  const limit = options?.limit ?? ROOM_SCAN_LIMIT
  const entries: RoomEntries[] = []

  for (let index = 0; index < uniqueRoomIds.length; index += CONCURRENCY) {
    const batch = uniqueRoomIds.slice(index, index + CONCURRENCY)
    const results = await Promise.all(
      batch.map(async (roomId) => {
        try {
          const outcome = await matrixRoomTimelineService.getRoomFiles(roomId, { limit })
          return outcome.status === 'ok' ? { roomId, files: outcome.page.files } : { roomId, files: [] }
        } catch {
          return { roomId, files: [] }
        }
      })
    )
    entries.push(...results)
  }

  return mapRoomFileEntries(entries)
}
