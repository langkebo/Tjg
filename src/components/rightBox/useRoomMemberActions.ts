import { useI18n } from 'vue-i18n'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { useGroupStore } from '@/stores/domains/chat/group'

/** 房间成员管理操作：踢出/封禁（带确认弹窗）与解封（直接操作） */
export const useRoomMemberActions = (getRoomId: () => string) => {
  const { t } = useI18n()
  const { showFeedback } = useActionFeedback()
  const groupStore = useGroupStore()

  // 踢出成员（带确认弹窗）
  const handleKick = async (userId: string) => {
    if (!userId) return
    window.$dialog?.warning({
      title: t('room.detail.kick_member'),
      content: t('room.detail.kick_confirm'),
      positiveText: t('common.confirm'),
      negativeText: t('common.cancel'),
      onPositiveClick: async () => {
        try {
          const success = await groupStore.kickUser(getRoomId(), userId)
          if (success) {
            showFeedback(t('room.detail.kick_success'), 'success')
          } else {
            showFeedback(t('room.detail.kick_failed'), 'error')
          }
        } catch {
          showFeedback(t('room.detail.kick_failed'), 'error')
        }
      }
    })
  }

  // 封禁成员（带确认弹窗）
  const handleBan = async (userId: string) => {
    if (!userId) return
    window.$dialog?.warning({
      title: t('room.detail.ban_member'),
      content: t('room.detail.ban_confirm'),
      positiveText: t('common.confirm'),
      negativeText: t('common.cancel'),
      onPositiveClick: async () => {
        try {
          const success = await groupStore.banUser(getRoomId(), userId)
          if (success) {
            showFeedback(t('room.detail.ban_success'), 'success')
          } else {
            showFeedback(t('room.detail.ban_failed'), 'error')
          }
        } catch {
          showFeedback(t('room.detail.ban_failed'), 'error')
        }
      }
    })
  }

  // 解封成员（直接操作，无需确认）
  const handleUnban = async (userId: string) => {
    if (!userId) return
    try {
      const success = await groupStore.unbanUser(getRoomId(), userId)
      if (success) {
        showFeedback(t('room.detail.unban_success'), 'success')
      } else {
        showFeedback(t('room.detail.unban_failed'), 'error')
      }
    } catch {
      showFeedback(t('room.detail.unban_failed'), 'error')
    }
  }

  return { handleKick, handleBan, handleUnban }
}
