import { closeToast, showConfirmDialog, showLoadingToast } from 'vant'
import { onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useMessage } from '@/composables/chat/useMessage'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { useWindowSessionReady } from '@/composables/common/useWindowSessionReady'
import { usePrivateRoomActions } from '@/composables/secretChat/usePrivateRoomActions'
import { NotificationTypeEnum } from '@/enums'
import { matrixSessionService } from '@/services/matrix/auth/MatrixSessionService'
import { sessionOrchestrator } from '@/services/matrix/auth/SessionOrchestrator'
import { matrixClientService } from '@/services/matrix/MatrixClientService'
import { matrixReceiptService } from '@/services/matrix/messaging/MatrixReceiptService'
import { matrixRoomNotificationService } from '@/services/matrix/notifications/MatrixRoomNotificationService'
import { useChatArchiveStore } from '@/stores/domains/chat/archive'
import type { SessionItem } from '@/stores/domains/chat/chat'
import { useChatStore } from '@/stores/domains/chat/chat'
import { useContactStore } from '@/stores/domains/chat/contacts'
import { useGlobalStore } from '@/stores/domains/widget/global'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('MobileMessageActions')

/**
 * 移动端会话操作 composable
 * 负责:删除/置顶/已读未读/下拉刷新 + matrix 同步事件订阅
 *
 * 注:maskHandler.close 由调用方在每次操作结束时触发,以便联动长按菜单状态
 */
export function useMobileMessageActions(opts: {
  maskHandler: { close: () => void }
  currentLongPressItem: { value: SessionItem | null }
}) {
  const { t } = useI18n()
  const { showFeedback } = useActionFeedback()
  const { handleMsgDelete } = useMessage()
  const { isRoomPrivate, togglePrivateRoom } = usePrivateRoomActions()
  const chatStore = useChatStore()
  const contactStore = useContactStore()
  const globalStore = useGlobalStore()
  const archiveStore = useChatArchiveStore()

  const loading = ref(false)
  const refreshCount = ref(0)

  const handleDelete = async (item: SessionItem | null) => {
    if (!item) return
    try {
      await handleMsgDelete(item.roomId)
    } catch (error) {
      logger.error('删除会话失败:', error)
    } finally {
      opts.maskHandler.close()
    }
  }

  const handleToggleTop = async (item: SessionItem | null) => {
    if (!item) return
    try {
      const newTopState = !item.top
      await matrixSessionService.setSessionTop(item.roomId, newTopState)
      chatStore.updateSession(item.roomId, { top: newTopState })
    } catch (error) {
      logger.error('置顶操作失败:', error)
    } finally {
      opts.maskHandler.close()
    }
  }

  const handleToggleReadStatus = async (markAsRead: boolean, sessionItem?: SessionItem | null) => {
    const targetItem = sessionItem || opts.currentLongPressItem.value
    if (!targetItem) return

    const item = targetItem
    const previousUnreadCount = item.unreadCount

    try {
      const unreadCount = markAsRead ? 0 : 1
      const successMsg = markAsRead ? t('mobile_home.marked_as_read') : t('mobile_home.marked_as_unread')

      chatStore.updateSession(item.roomId, { unreadCount })
      globalStore.updateGlobalUnreadCount()

      if (markAsRead) {
        await matrixReceiptService.markRoomAsRead(item.roomId)
      }

      showFeedback(successMsg, 'success')
    } catch (error) {
      chatStore.updateSession(item.roomId, { unreadCount: previousUnreadCount })
      globalStore.updateGlobalUnreadCount()

      const errorMsg = markAsRead ? t('mobile_home.mark_as_read_failed') : t('mobile_home.mark_as_unread_failed')
      showFeedback(errorMsg, 'error')
      logger.error(errorMsg, error)
    } finally {
      opts.maskHandler.close()
    }
  }

  /** 设为私密 / 取消私密：守卫（单聊、已配置、已解锁）全部在 togglePrivateRoom 内。 */
  const handleTogglePrivate = async (item: SessionItem | null) => {
    if (!item) return
    // 加密确认通过后最长还要等待约 4 秒本地 state 生效，遮罩期间必须有加载反馈。
    // 不使用 forbidClick，避免挡住加密确认弹窗的按钮。
    showLoadingToast({
      message: t('mobile_home.private_room_processing'),
      duration: 0,
      forbidClick: false
    })
    try {
      await togglePrivateRoom(item, {
        confirmEnableEncryption: async () => {
          try {
            await showConfirmDialog({
              title: t('home.secret_chat.encryption_confirm_title'),
              message: t('home.secret_chat.encryption_confirm_message'),
              confirmButtonText: t('home.secret_chat.encryption_confirm_ok'),
              cancelButtonText: t('home.secret_chat.encryption_confirm_cancel')
            })
            return true
          } catch {
            return false
          }
        }
      })
    } catch (error) {
      logger.error('切换私密会话失败:', error)
    } finally {
      closeToast()
      opts.maskHandler.close()
    }
  }

  /** 免打扰 / 取消免打扰（会话通知规则走 MatrixRoomNotificationService） */
  const handleToggleMute = async (item: SessionItem | null) => {
    if (!item) return
    const nextMuted = item.muteNotification !== NotificationTypeEnum.NOT_DISTURB
    const newType = nextMuted ? NotificationTypeEnum.NOT_DISTURB : NotificationTypeEnum.RECEPTION
    try {
      await matrixRoomNotificationService.setRoomNotification(item.roomId, newType)
      chatStore.updateSession(item.roomId, { muteNotification: newType })
      chatStore.updateTotalUnreadCount()
      showFeedback(nextMuted ? t('mobile_home.muted_success') : t('mobile_home.unmuted_success'), 'success')
    } catch (error) {
      logger.error('免打扰切换失败:', error)
      showFeedback(t('mobile_home.mute_failed'), 'error')
    } finally {
      opts.maskHandler.close()
    }
  }

  /** 归档 / 取消归档（m.tag 账户数据，跨设备持久化） */
  const handleToggleArchive = async (item: SessionItem | null) => {
    if (!item) return
    const nextArchived = !archiveStore.isArchived(item.roomId)
    const ok = await archiveStore.setArchived(item.roomId, nextArchived)
    showFeedback(
      ok
        ? nextArchived
          ? t('mobile_home.archived_success')
          : t('mobile_home.unarchived_success')
        : t('mobile_home.archive_failed'),
      ok ? 'success' : 'error'
    )
    opts.maskHandler.close()
  }

  const onRefresh = () => {
    loading.value = true
    refreshCount.value++

    const apiPromise = chatStore.getSessionList(true)
    const delayPromise = new Promise((resolve) => setTimeout(resolve, 500))

    Promise.all([apiPromise, delayPromise])
      .then(([res]) => {
        loading.value = false
        logger.debug('刷新完成', res)
      })
      .catch((error) => {
        loading.value = false
        logger.error('刷新会话列表失败:', error)
      })
  }

  /**
   * 同步状态驱动的兜底刷新。
   *
   * 移动端此前只在「页面挂载 + 下拉刷新」拉会话列表：登录后若首次拉取早于 sliding sync
   * 把房间灌进 store（bootstrap 与页面 onMounted 抢跑），列表会一直空到用户手动下拉 —— 而
   * 用户看到的是「暂无会话」，不会想到去下拉。这里在 sync 到达后补一次，3s 节流防抖。
   */
  let lastSessionRefreshAt = Date.now()
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  const refreshSessionsOnSync = () => {
    // 3s 节流改为尾部补刷：PREPARED 后紧跟的 SYNCING 早于房间落库，
    // 直接 return 会让首屏「暂无会话」一直空到手动下拉（G-07/J-12 冷启动）。
    if (refreshTimer) return
    const run = () => {
      refreshTimer = null
      lastSessionRefreshAt = Date.now()
      void chatStore.getSessionList(true).catch((err) => {
        logger.warn('同步后刷新会话列表失败:', err)
      })
    }
    const wait = Math.max(0, 3000 - (Date.now() - lastSessionRefreshAt))
    if (wait === 0) {
      run()
      return
    }
    refreshTimer = setTimeout(run, wait)
  }

  const handleSyncEvent = (payload: { state?: string }) => {
    const state = payload?.state
    if (state === 'PREPARED') {
      contactStore.getContactList(true)
      refreshSessionsOnSync()
      return
    }
    // SYNCING 时如果列表还是空的（首屏抢跑 / 首次同步还没落库），补一次
    if (state === 'SYNCING' && chatStore.sessionList.length === 0) {
      refreshSessionsOnSync()
    }
  }

  const handleTimelineEvent = () => {
    contactStore.getContactList(false)
  }

  onMounted(async () => {
    // 先订阅同步事件再等待：等待期间若 PREPARED 到达也能触发补刷
    matrixClientService.on('sync', handleSyncEvent as (...args: unknown[]) => void)
    matrixClientService.on('timeline', handleTimelineEvent as (...args: unknown[]) => void)
    // 冷启动首屏：client 未恢复 / 初始 sync 未就绪时抢跑拉列表只会拿到空结果，
    // 页面会先显示「暂无会话」约 3 秒。先等会话恢复 + 初始 sync 就绪再拉。
    try {
      const readyState = await useWindowSessionReady().ensureSessionReady()
      if (readyState === 'ready') {
        await sessionOrchestrator.waitSyncPrepared(10_000)
      }
    } catch (err) {
      logger.warn('等待会话同步就绪失败:', err)
    }
    try {
      await chatStore.getSessionList(true)
      // 首次拉取可能仍早于房间落库，列表为空时安排一次尾部补刷
      if (chatStore.sessionList.length === 0) refreshSessionsOnSync()
    } catch (err) {
      logger.error('初始加载会话列表失败:', err)
    }
    try {
      await contactStore.getContactList(true)
    } catch (err) {
      logger.error('初始加载联系人失败:', err)
    }
  })

  onUnmounted(() => {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    matrixClientService.off('sync', handleSyncEvent as (...args: unknown[]) => void)
    matrixClientService.off('timeline', handleTimelineEvent as (...args: unknown[]) => void)
  })

  return {
    loading,
    refreshCount,
    handleDelete,
    handleToggleTop,
    handleToggleReadStatus,
    handleTogglePrivate,
    handleToggleMute,
    handleToggleArchive,
    isRoomPrivate,
    onRefresh
  }
}
