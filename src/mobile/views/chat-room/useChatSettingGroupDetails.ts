import { ref } from 'vue'
import type { useAnnouncementStore } from '@/stores/domains/chat/announcement'
import type { MatrixGroupInfo, useGroupStore } from '@/stores/domains/chat/group'
import type { useGlobalStore } from '@/stores/domains/widget/global'
import type { Logger } from '@/utils/Logger'

type GroupAnnouncementListResponse = Awaited<
  ReturnType<ReturnType<typeof useAnnouncementStore>['getGroupAnnouncementList']>
>
type GroupAnnouncementListItem = GroupAnnouncementListResponse['records'][number]

interface ChatSettingGroupDetailsOptions {
  logger: Logger
  globalStore: ReturnType<typeof useGlobalStore>
  groupStore: ReturnType<typeof useGroupStore>
  announcementStore: ReturnType<typeof useAnnouncementStore>
  isLord: { value: boolean }
  isAdmin: { value: boolean }
}

/** 移动端群设置页：群公告、群资料与成员头像选项加载。 */
export function useChatSettingGroupDetails(deps: ChatSettingGroupDetailsOptions) {
  const { logger, globalStore, groupStore, announcementStore, isLord, isAdmin } = deps
  const announError = ref(false)
  const announNum = ref(0)
  const isAddAnnoun = ref(false)
  const announList = ref<GroupAnnouncementListItem[]>([])
  const groupInfo = ref<MatrixGroupInfo | null>(null)
  const groupInfoLoadFailed = ref(false)
  const avatarValue = ref('')
  const options = ref<Array<{ name: string; src: string }>>([])

  const handleLoadGroupAnnoun = async () => {
    const roomId = globalStore.currentSessionRoomId
    if (!roomId) {
      logger.error('No roomId for current session')
      return
    }
    announError.value = false
    isAddAnnoun.value = isLord.value || isAdmin.value
    try {
      const data = await announcementStore.getGroupAnnouncementList(roomId, 1, 10)
      // store 内部吞掉异常、只置失败标志，返回值永远是真值对象，必须读回标志判断
      announError.value = announcementStore.announError
      if (announError.value) {
        // 保留已加载的列表，避免失败时把公告清空伪装成「暂无公告」
        return
      }
      if (data) {
        announList.value = data.records
        if (announList.value && announList.value.length > 0) {
          const topAnnouncement = announList.value.find((item) => item.top)
          if (topAnnouncement) {
            announList.value = [topAnnouncement, ...announList.value.filter((item) => !item.top)]
          }
        }
        announNum.value = data.total
      }
    } catch (error) {
      logger.error('Failed to load group announcements:', error)
      announError.value = true
    }
  }

  const fetchGroupMembers = async (roomId: string) => {
    try {
      const userList = groupStore.getUserListByRoomId(roomId)
      const memberDetails = userList.map((member) => {
        const userInfo = groupStore.getUserInfo(member.uid)
        if (!userInfo) return { name: member.name || member.uid, src: member.avatar || '' }
        return {
          name: userInfo.name || member.name || member.uid,
          src: userInfo.avatar || member.avatar
        }
      })
      options.value = memberDetails
    } catch (error) {
      logger.error('Failed to fetch group members:', error)
    }
  }

  /** 读取群资料与成员；失败或返回空时置错误态，由子组件提供重试入口 */
  const loadGroupDetails = async () => {
    const roomId = globalStore.currentSessionRoomId
    groupInfoLoadFailed.value = false
    try {
      const response = await groupStore.loadGroupInfo(roomId)
      await groupStore.loadRoomMembers(roomId, true)

      if (!response) {
        groupInfoLoadFailed.value = true
        return
      }

      groupInfo.value = response
      avatarValue.value = response.avatar || response.avatarUrl || ''
      await fetchGroupMembers(roomId)
    } catch (error) {
      logger.error('Failed to fetch group details:', error)
      groupInfoLoadFailed.value = true
    }
  }

  return {
    announError,
    announNum,
    isAddAnnoun,
    announList,
    groupInfo,
    groupInfoLoadFailed,
    avatarValue,
    options,
    handleLoadGroupAnnoun,
    loadGroupDetails
  }
}
