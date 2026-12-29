import { defineStore } from 'pinia'
import { ref } from 'vue'
import { roomOperations } from '@/services/matrix/room/RoomOperations'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('ChatArchiveStore')

/**
 * 会话归档使用的 Matrix 房间标签。
 * 走 m.tag 账户数据（roomOperations.setTag/removeTag），跨设备持久化。
 */
export const SESSION_ARCHIVE_TAG = 'u.archive'

/**
 * 会话归档状态（移动端长按菜单「归档 / 取消归档」与已归档会话列表共用）。
 * 归档标签随 m.tag 同步，本 store 仅缓存当前会话列表的归属结果。
 */
export const useChatArchiveStore = defineStore('chatArchive', () => {
  const archivedIds = ref<Set<string>>(new Set())
  const updatingIds = ref<Set<string>>(new Set())
  let loadedRoomKey = ''

  const isArchived = (roomId: string): boolean => archivedIds.value.has(roomId)

  /** 拉取当前会话列表各房间的归档标签；每个房间一次本地 account data 读取，不触发网络请求。 */
  const ensureLoaded = async (roomIds: string[]): Promise<void> => {
    const roomKey = roomIds.join(',')
    if (!roomKey || roomKey === loadedRoomKey) return
    loadedRoomKey = roomKey
    const next = new Set<string>()
    await Promise.all(
      roomIds.map(async (roomId) => {
        try {
          const tags = await roomOperations.getTags(roomId)
          if (SESSION_ARCHIVE_TAG in tags) next.add(roomId)
        } catch (err) {
          logger.debug(`读取会话归档标签失败 roomId=${roomId}`, err)
        }
      })
    )
    archivedIds.value = next
  }

  /** 归档 / 取消归档：写入或删除 m.tag 标签，成功后更新本地缓存。 */
  const setArchived = async (roomId: string, archived: boolean): Promise<boolean> => {
    if (!roomId || updatingIds.value.has(roomId)) return false
    updatingIds.value = new Set(updatingIds.value).add(roomId)
    try {
      if (archived) {
        await roomOperations.setTag(roomId, SESSION_ARCHIVE_TAG)
      } else {
        await roomOperations.removeTag(roomId, SESSION_ARCHIVE_TAG)
      }
      const next = new Set(archivedIds.value)
      if (archived) next.add(roomId)
      else next.delete(roomId)
      archivedIds.value = next
      return true
    } catch (err) {
      logger.error(`切换会话归档状态失败 roomId=${roomId} archived=${archived}`, err)
      return false
    } finally {
      const nextUpdating = new Set(updatingIds.value)
      nextUpdating.delete(roomId)
      updatingIds.value = nextUpdating
    }
  }

  /** 会话列表重建后重置缓存，下一次 ensureLoaded 会重新读取标签。 */
  const resetLoaded = () => {
    loadedRoomKey = ''
  }

  return { archivedIds, updatingIds, ensureLoaded, isArchived, setArchived, resetLoaded }
})
