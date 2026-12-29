import { ref, watch } from 'vue'
import { useWindowSessionReady } from '@/composables/common/useWindowSessionReady'
import type { IndexedMobileFile } from '@/mobile/views/my/mobileFileIndex'
import { loadMobileRemoteFiles } from '@/mobile/views/my/mobileRemoteFileIndex'
import type { SessionItem } from '@/stores/domains/chat/chat'

/**
 * 移动端文件页远端扫描。
 *
 * E-02/I-01：冷启动直接进入本页时 sessionList 可能尚未由同步回填，
 * 首次扫描拿到空房间列表会永远停在「暂无文件」；房间列表到位后补扫一次。
 */
export function useMobileRemoteFiles(getSessionList: () => SessionItem[] | undefined) {
  /** 服务端扫描出的文件（冷启动内存里没有各房间消息时仍能展示历史文件） */
  const remoteFiles = ref<IndexedMobileFile[]>([])
  /** 远端文件扫描进行中：首屏尚未扫完时不能先渲染「暂无文件」 */
  const remoteLoading = ref(true)
  let scannedRoomKey = ''

  const roomIdsOf = () => (getSessionList() ?? []).map((session) => session.roomId)

  async function loadRemoteFiles(): Promise<void> {
    const roomIds = roomIdsOf()
    if (roomIds.length === 0) {
      // 等待会话恢复后由上面的 watch 触发补扫；无会话时结束 loading，走空态
      const state = await useWindowSessionReady().ensureSessionReady()
      if (roomIdsOf().length === 0) {
        if (state === 'ready' || state === 'no-session') remoteLoading.value = false
        return
      }
      return loadRemoteFiles()
    }
    const roomKey = roomIds.join(',')
    if (roomKey === scannedRoomKey) return
    remoteLoading.value = true
    try {
      remoteFiles.value = await loadMobileRemoteFiles(roomIds)
      scannedRoomKey = roomKey
    } finally {
      remoteLoading.value = false
    }
  }

  watch(
    () => (getSessionList() ?? []).map((session) => session.roomId).join(','),
    (roomKey) => {
      if (roomKey && roomKey !== scannedRoomKey) void loadRemoteFiles()
    }
  )

  return { remoteFiles, remoteLoading, loadRemoteFiles }
}
