<template>
  <AutoFixHeightPage :show-footer="false">
    <template #header>
      <HeaderBar
        :isOfficial="false"
        border
        :hidden-right="true"
        :room-name="t('mobile_chat_setting.title', { t: title })" />
    </template>

    <template #container>
      <div class="flex flex-col overflow-auto h-full">
        <div class="flex flex-col gap-15px py-15px px-20px flex-1 min-h-0 z-1">
          <div class="bg-[--tjg-surface-panel] rounded-10px p-0">
            <div
              v-clickable
              class="flex py-10px rounded-10px w-full items-center gap-10px"
              data-testid="chat-setting-group-avatar"
              @click="clickInfo">
              <!-- 群头像 -->
              <div class="flex justify-center">
                <div class="rounded-full relative bg-[--tjg-surface-panel] w-38px h-38px overflow-hidden ml-10px">
                  <img
                    class="absolute size-38px rounded-full object-cover centered-overlay"
                    :src="AvatarUtils.getAvatarUrl(activeItem?.avatar || '')"
                    :alt="t('mobile_contact.avatar.group')"
                    @error="($event.target as HTMLImageElement).src = '/logo.png'" />
                </div>
                <input
                  v-if="isGroup"
                  ref="fileInput"
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  class="hidden"
                  @change="handleFileChange" />
                <AvatarCropper
                  ref="cropperRef"
                  v-model:show="showCropper"
                  :image-url="localImageUrl"
                  @crop="handleCrop" />
              </div>

              <div class="text-14px flex items-center h-full gap-5px">
                <span>
                  {{ activeItem?.name || '' }}
                </span>
                <span v-if="activeItem?.hotFlag === 1">
                  <svg class="w-18px h-18px iconpark-icon text-[--tjg-color-primary-500]" aria-hidden="true">
                    <use href="#auth"></use>
                  </svg>
                </span>
              </div>
            </div>
          </div>

          <!-- 群成员与管理入口：权限判定仍由父组件完成 -->
          <ChatSettingMemberSection
            :show="isGroup"
            :show-manage-entry="isGroup && groupStore.isAdminOrLord() && globalStore.currentSessionRoomId !== '1'"
            @manage-members="toManageGroupMember" />

          <div
            v-clickable
            class="bg-[--tjg-surface-panel] rounded-10px p-15px cursor-pointer"
            @click="handleSearchChatContent">
            {{ t('mobile_chat_setting.search_history') }}
          </div>

          <!-- 群公告 & 信息 -->
          <ChatSettingRoomInfo
            :avatar-mxc="avatarValue"
            :can-edit="isGroup && groupStore.isAdminOrLord()"
            :group-info="groupInfo"
            :announcements="announList"
            :initial-remark="initialRoomRemark"
            :announcements-error="announError"
            :group-info-error="groupInfoLoadFailed"
            @retry-announcements="handleLoadGroupAnnoun"
            @retry-group-info="loadGroupDetails" />

          <!-- 设置 -->
          <ChatSettingToggles
            :can-upgrade="isGroup && roomUpgradeFlow.canUpgrade.value"
            :current-version="roomUpgradeFlow.currentVersion.value"
            :can-manage="isGroup && listMgmt.canManage.value"
            :allowlist-count="listMgmt.allowlistCount.value"
            :denylist-count="listMgmt.denylistCount.value"
            @upgrade="showRoomUpgrade = true"
            @manage="openListManagement" />

          <van-button
            plain
            class="cursor-pointer text-red text-14px rounded-10px w-full mb-20px"
            @click="handleClearHistory">
            {{ t('mobile_chat_setting.delete_chat_history') }}
          </van-button>

          <div class="mt-auto flex justify-center mb-20px">
            <van-button
              class="w-full"
              v-if="isGroup && globalStore.currentSessionRoomId !== '1'"
              plain
              round
              type="danger"
              size="large"
              @click="handleExit">
              {{
                isGroup
                  ? isLord
                    ? t('mobile_chat_setting.disband_group')
                    : t('mobile_chat_setting.leave_group')
                  : t('mobile_chat_setting.delete_friend')
              }}
            </van-button>
            <div class="h-1px"></div>
          </div>
        </div>
      </div>
    </template>
  </AutoFixHeightPage>
  <MobileRoomUpgradeDialog
    v-model:visible="showRoomUpgrade"
    :room-id="currentSessionRoomId"
    :can-upgrade="!!isAdmin"
    @upgraded="handleRoomUpgraded" />
  <MobileListManagementDialog
    v-model:visible="showListManagement"
    :room-id="currentSessionRoomId"
    :can-manage="!!isAdmin"
    :initial-tab="listManagementTab" />
</template>

<script setup lang="ts">
import { showConfirmDialog } from 'vant'
import { useI18n } from 'vue-i18n'
import MobileListManagementDialog from '#/views/chat-room/MobileListManagementDialog.vue'
import MobileRoomUpgradeDialog from '#/views/chat-room/MobileRoomUpgradeDialog.vue'
import { useMobileChatRouteSession } from '#/views/chat-room/useMobileChatRouteSession'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { useMitt } from '@/composables/common/useMitt'
import { useRoomListManagement } from '@/composables/room/useRoomListManagement'
import { useRoomUpgradeFlow } from '@/composables/room/useRoomUpgradeFlow'
import { useAvatarUpload } from '@/composables/user/useAvatarUpload'
import { MittEnum, RoomTypeEnum, TauriCommand } from '@/enums'
import ChatSettingRoomInfo from '@/mobile/views/chat-room/components/ChatSettingRoomInfo.vue'
import ChatSettingToggles from '@/mobile/views/chat-room/components/ChatSettingToggles.vue'
import ChatSettingMemberSection from '@/mobile/views/chat-room/setting/ChatSettingMemberSection.vue'
import router from '@/router'
import { useAnnouncementStore } from '@/stores/domains/chat/announcement'
import { useChatStore } from '@/stores/domains/chat/chat'
import { useContactStore } from '@/stores/domains/chat/contacts'
import { useGroupStore } from '@/stores/domains/chat/group'
import { useUserStore } from '@/stores/domains/user/user'
import { useGlobalStore } from '@/stores/domains/widget/global'
import { AvatarUtils } from '@/utils/AvatarUtils'
import { createLogger } from '@/utils/Logger'
import { invokeWithErrorHandler } from '@/utils/TauriInvokeHandler'
import { useChatSettingGroupDetails } from './useChatSettingGroupDetails'

const logger = createLogger('ChatSetting')

defineOptions({
  name: 'mobileChatSetting'
})

const { t } = useI18n()
const { showFeedback } = useActionFeedback()

const chatStore = useChatStore()
const globalStore = useGlobalStore()
const groupStore = useGroupStore()
const announcementStore = useAnnouncementStore()
const contactStore = useContactStore()
const userStore = useUserStore()
const { openRoomFromRoute, cancelRouteOpen } = useMobileChatRouteSession()

const routeRoomId = (() => {
  const raw = router.currentRoute.value?.query?.roomId
  return typeof raw === 'string' ? raw.trim() : ''
})()

if (routeRoomId && globalStore.currentSessionRoomId !== routeRoomId) {
  // D-03：设置页不需要加载消息，静默同步当前会话元信息，避免触发 changeRoom 失败 toast
  globalStore.updateCurrentSessionRoomIdSilently(routeRoomId)
}

const { currentSessionRoomId } = storeToRefs(globalStore)

const title = computed(() =>
  isGroup.value ? t('mobile_chat_setting.type.group') : t('mobile_chat_setting.type.single_chat')
)
const isGroup = computed(() => globalStore.currentSession?.type === RoomTypeEnum.GROUP)

const isLord = computed(() => {
  // 角色口径统一走群 store：本地 roleId 映射是 0=群主/1=管理员/2=普通，
  // 与 RoleEnum(1/2/3) 不同，直接比较数字会把管理员判成群主、普通成员判成管理员
  return groupStore.isCurrentLord(userStore.userInfo?.uid ?? '')
})
const isAdmin = computed(() => {
  return groupStore.isAdmin(userStore.userInfo?.uid ?? '')
})

const showRoomUpgrade = ref(false)
const roomUpgradeFlow = useRoomUpgradeFlow({
  roomId: currentSessionRoomId.value,
  canUpgrade: isAdmin.value
})

const showListManagement = ref(false)
const listManagementTab = ref<'allowlist' | 'denylist'>('allowlist')
const listMgmt = useRoomListManagement({
  roomId: currentSessionRoomId.value,
  canManage: isAdmin.value
})

const openListManagement = (tab: 'allowlist' | 'denylist') => {
  listManagementTab.value = tab
  showListManagement.value = true
}

const {
  announError,
  announList,
  groupInfo,
  groupInfoLoadFailed,
  avatarValue,
  handleLoadGroupAnnoun,
  loadGroupDetails
} = useChatSettingGroupDetails({ logger, globalStore, groupStore, announcementStore, isLord, isAdmin })

const initialRoomRemark = ref('')
const { currentSession: activeItem } = storeToRefs(globalStore)
const friend = computed(() => contactStore.contactsList.find((item) => item.userId === activeItem.value?.detailId))

const {
  localImageUrl,
  showCropper,
  openAvatarCropper,
  handleFileChange,
  handleCrop: onCrop
} = useAvatarUpload({
  onSuccess: async (mxcUrl) => {
    const roomId = currentSessionRoomId.value
    if (!roomId) return
    const ok = await groupStore.setRoomAvatar(roomId, mxcUrl)
    if (!ok) {
      showFeedback(t('mobile_chat_setting.setting_failed'), 'error')
      return
    }
    avatarValue.value = mxcUrl
    if (activeItem.value) {
      activeItem.value.avatar = mxcUrl
    }
    chatStore.updateSession(roomId, { avatar: mxcUrl })
    showFeedback(t('mobile_chat_setting.group_avatar_updated'), 'success')
  }
})

const handleCrop = async (cropBlob: Blob) => {
  await onCrop(cropBlob)
}

const toManageGroupMember = () => {
  router.push({ name: 'manageGroupMember' })
}

async function handleClearHistory() {
  const roomId = currentSessionRoomId.value
  if (!roomId) {
    showFeedback(t('mobile_chat_setting.session_not_ready'), 'warning')
    return
  }

  try {
    await showConfirmDialog({
      title: t('components.common.confirm'),
      message: t('mobile_chat_setting.confirm_clear_history'),
      confirmButtonText: t('components.common.confirm'),
      cancelButtonText: t('components.common.cancel')
    })
  } catch {
    return
  }

  try {
    await invokeWithErrorHandler<number>(TauriCommand.DELETE_ROOM_MESSAGES, { roomId })
    chatStore.clearRoomHistory(roomId)
    showFeedback(t('mobile_chat_setting.clear_history_success'), 'success')
  } catch (error) {
    logger.error('Failed to clear chat history:', error)
    showFeedback(t('mobile_chat_setting.clear_history_failed'), 'error')
  }
}

async function handleExit() {
  try {
    await showConfirmDialog({
      title: t('components.common.confirm'),
      message: isGroup.value
        ? isLord.value
          ? t('mobile_chat_setting.confirm_disband_group')
          : t('mobile_chat_setting.confirm_leave_group')
        : t('mobile_chat_setting.confirm_delete_friend')
    })

    const session = activeItem.value
    if (!session) {
      showFeedback(t('mobile_chat_setting.session_not_exist'), 'warning')
      return
    }
    try {
      if (isGroup.value) {
        if (isLord.value) {
          if (currentSessionRoomId.value === '1') {
            showFeedback(t('mobile_chat_setting.disband_channel_failed'), 'warning')
            return
          }
          groupStore.dissolveGroup(currentSessionRoomId.value).then(() => {
            showFeedback(t('mobile_chat_setting.group_disbanded'), 'success')
            chatStore.removeSession(currentSessionRoomId.value)
            useMitt.emit(MittEnum.DELETE_SESSION, currentSessionRoomId.value)
          })
        } else {
          if (currentSessionRoomId.value === '1') {
            showFeedback(t('mobile_chat_setting.leave_channel_failed'), 'warning')
            return
          }
          groupStore.exitGroup(currentSessionRoomId.value).then(() => {
            showFeedback(t('mobile_chat_setting.group_left'), 'success')
            chatStore.removeSession(currentSessionRoomId.value)
            useMitt.emit(MittEnum.DELETE_SESSION, currentSessionRoomId.value)
          })
        }
      } else {
        const detailId = session.detailId
        if (!detailId) {
          showFeedback(t('mobile_chat_setting.get_friend_info_failed'), 'warning')
          return
        }
        await contactStore.onDeleteFriend(detailId)
        showFeedback(t('mobile_chat_setting.delete_friend_success'), 'success')
      }
      router.push('/mobile/message')
    } catch (error) {
      logger.error('Operation failed:', error)
    }
  } catch {
    // user cancelled
  }
}

/**
 * 房间升级完成后旧 roomId 已失效，必须跳到替代房间，否则停留在已废弃的房间设置页。
 * 用 replace 而不是 push：返回键不应回到旧房间。
 */
const handleRoomUpgraded = (replacementRoomId: string) => {
  showRoomUpgrade.value = false
  logger.info('Room upgraded, switching to replacement room:', replacementRoomId)
  router.replace({ name: 'mobileChatMain', params: { roomId: replacementRoomId } })
}

const clickInfo = () => {
  if (isGroup.value) {
    if (!groupStore.isAdminOrLord()) {
      showFeedback(t('mobile_chat_setting.group_manage_no_permission'), 'warning')
      return
    }
    openAvatarCropper()
  } else {
    const detailId = activeItem.value?.detailId
    if (!detailId) {
      showFeedback(t('mobile_chat_setting.session_not_ready'), 'warning')
      return
    }
    router.push(`/mobile/mobileFriends/friendInfo/${detailId}`)
  }
}

const handleSearchChatContent = () => {
  router.push({
    name: 'mobileSearchChatContent'
  })
}

onMounted(async () => {
  if (routeRoomId && !chatStore.getSession(routeRoomId)) {
    await openRoomFromRoute(routeRoomId, { silent: true })
    if (router.currentRoute.value?.name !== 'mobileChatSetting') return
  }
  await handleLoadGroupAnnoun()
  if (isGroup.value) {
    await loadGroupDetails()
  } else {
    // 冷启动/直链进入设置页时联系人尚未拉取，先补齐联系人再回填备注
    if (!friend.value) {
      await contactStore.getContactList()
    }
    // 单聊设置页「备注」输入框读写的是好友 note（自由文本），
    // 不是好友备注名 remark（display_name），否则重进设置页回显旧值
    initialRoomRemark.value = friend.value?.note || ''
  }
})

onUnmounted(cancelRouteOpen)
</script>

<style scoped lang="scss">
.centered-overlay {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
}
</style>
