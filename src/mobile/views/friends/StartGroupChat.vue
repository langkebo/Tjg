<template>
  <div class="flex w-full flex-col h-full">
    <HeaderBar
      :isOfficial="false"
      :hidden-right="true"
      :enable-default-background="false"
      :enable-shadow="false"
      :room-name="t('mobile_chat_setting.start_group_chat')" />

    <!-- 顶部搜索框 -->
    <div class="px-16px mt-10px">
      <van-field
        v-model="keyword"
        :placeholder="t('mobile_chat_setting.search_contacts_hint')"
        clearable
        autocomplete="off"
        :spellcheck="false"
        autocorrect="off"
        autocapitalize="off">
        <template #left-icon>
          <svg class="w-12px h-12px" aria-hidden="true"><use href="#search"></use></svg>
        </template>
      </van-field>
    </div>

    <!-- 联系人列表 -->
    <div ref="scrollArea" class="flex-1 overflow-y-auto px-16px mt-10px" :style="{ height: scrollHeight + 'px' }">
      <div class="max-h-[calc(100dvh-150px)] overflow-y-auto">
        <MobileAsyncState v-if="contactsLoading && filteredContacts.length === 0" state="loading" min-height="240px" />
        <MobileAsyncState
          v-else-if="showNoContactResult"
          state="empty"
          :empty-text="t('mobile_contact.search_no_result')"
          min-height="240px" />
        <MobileAsyncState
          v-else-if="showContactsError"
          state="error"
          :error-detail="contactStore.lastFriendError?.message ?? ''"
          min-height="240px"
          @retry="retryLoadContacts" />
        <MobileAsyncState
          v-else-if="filteredContacts.length === 0"
          state="empty"
          :empty-text="t('mobile_contact.empty_contacts')"
          min-height="240px" />
        <van-checkbox-group v-else v-model="selectedList" class="flex flex-col gap-2">
          <div
            v-for="item in filteredContacts"
            :key="item.userId"
            class="rounded-10px border border-[--tjg-border-default] overflow-hidden">
            <van-checkbox
              :name="item.userId"
              shape="square"
              class="w-full flex items-center px-5px"
              :class="[
                'cursor-pointer select-none transition-colors duration-150',
                selectedList.includes(item.userId)
                  ? 'bg-[--tjg-surface-panel-muted] border-blue-300'
                  : 'hover:bg-[--tjg-surface-panel-muted] border-[--tjg-border-default]'
              ]">
              <template #default>
                <div class="flex items-center gap-10px px-8px py-10px">
                  <img
                    :src="AvatarUtils.getAvatarUrl(groupStore.getUserInfo(item.userId)?.avatar || item.avatarUrl, 96)"
                    class="size-44px rounded-full object-cover border-(1px solid var(--avatar-border-color))"
                    :alt="t('mobile_contact.avatar.user')"
                    @error="($event.target as HTMLImageElement).src = '/logo.png'" />
                  <div class="flex flex-col leading-tight truncate">
                    <span class="text-14px font-medium truncate">
                      {{
                        groupStore.getUserInfo(item.userId)?.name ||
                        item.remark ||
                        item.displayName ||
                        item.account ||
                        item.userId
                      }}
                    </span>
                    <div class="text-12px text-[--tjg-text-tertiary] flex items-center gap-4px truncate">
                      <template v-if="getUserState(item.userId)">
                        <img
                          class="size-12px rounded-50%"
                          :src="getUserState(item.userId)?.url"
                          :alt="getUserState(item.userId)?.title" />
                        <span>{{ getUserState(item.userId)?.title }}</span>
                      </template>
                      <template v-else>
                        <span
                          class="inline-block size-8px rounded-full"
                          :style="{
                            backgroundColor:
                              item.activeStatus === OnlineEnum.ONLINE
                                ? 'var(--tjg-status-online)'
                                : 'var(--tjg-status-offline)'
                          }"></span>
                        <span>
                          {{
                            item.activeStatus === OnlineEnum.ONLINE
                              ? t('mobile_contact.status.online')
                              : t('mobile_contact.status.offline')
                          }}
                        </span>
                      </template>
                    </div>
                  </div>
                </div>
              </template>
            </van-checkbox>
          </div>
        </van-checkbox-group>
      </div>
    </div>

    <!-- 底部操作栏 -->
    <div
      class="px-16px py-10px bg-[--tjg-surface-panel] border-t border-[--tjg-border-default] flex justify-between items-center">
      <div class="flex flex-col gap-2px">
        <span class="text-14px">{{ t('mobile_chat_setting.selected_count', { count: selectedList.length }) }}</span>
        <span v-if="selectedList.length === 1" class="text-12px text-[--tjg-color-warning-700]">
          {{ t('mobile_chat_setting.create_group_need_two') }}
        </span>
      </div>
      <van-button type="primary" :disabled="selectedList.length < 2" @click="createGroup">
        {{ t('mobile_chat_setting.start_group_chat') }}
      </van-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { OnlineEnum } from '@/enums'
import MobileAsyncState from '@/mobile/components/common/MobileAsyncState.vue'
import { matrixSessionService } from '@/services/matrix/auth/MatrixSessionService'
import { matrixClientService } from '@/services/matrix/MatrixClientService'
import { matrixRoomCreationService } from '@/services/matrix/room/CreationService'
import { Preset, Visibility } from '@/services/matrix/sdk'
import { useChatStore } from '@/stores/domains/chat/chat'
import { useContactStore } from '@/stores/domains/chat/contacts'
import { useGroupStore } from '@/stores/domains/chat/group'
import { useUserStatusStore } from '@/stores/domains/user/userStatus'
import { useGlobalStore } from '@/stores/domains/widget/global'
import { AvatarUtils } from '@/utils/AvatarUtils'

const { t } = useI18n()
const { showFeedback } = useActionFeedback()
const userStatusStore = useUserStatusStore()
const { stateList } = storeToRefs(userStatusStore)
const groupStore = useGroupStore()
const chatStore = useChatStore()
const globalStore = useGlobalStore()

const getUserState = (uid: string) => {
  const userInfo = groupStore.getUserInfo(uid)
  const userStateId = userInfo?.userStateId

  if (userStateId && userStateId !== '1') {
    return stateList.value.find((state: { id: string }) => state.id === userStateId)
  }
  return null
}

const contactStore = useContactStore()

const keyword = ref('')

const selectedList = ref<string[]>([])

const scrollHeight = ref(600)
/** 冷启动直接进入本页时联系人 store 尚未加载：必须在挂载时主动拉取，否则列表空白 */
const loadingContacts = ref(false)
const contactsLoading = computed(() => loadingContacts.value || contactStore.isLoading)

const loadContactsOnMount = async () => {
  if (contactStore.contactsList.length > 0 || contactStore.isLoading) return
  loadingContacts.value = true
  try {
    // 冷启动先等窗口级会话恢复，期间保持 loading 态，避免先闪一屏「暂无联系人」
    const { useWindowSessionReady } = await import('@/composables/common/useWindowSessionReady')
    await useWindowSessionReady().ensureSessionReady()
    await contactStore.getContactList(true)
  } finally {
    loadingContacts.value = false
  }
}

const retryLoadContacts = async () => {
  loadingContacts.value = true
  try {
    await contactStore.getContactList(true)
  } finally {
    loadingContacts.value = false
  }
}

onMounted(() => {
  scrollHeight.value = window.innerHeight - 180
  void loadContactsOnMount()
})

const filteredContacts = computed(() => {
  const contactsList = contactStore.contactsList.filter((c) => {
    if (c.userId === '1') {
      return false
    }
    return true
  })

  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return contactsList
  return contactsList.filter((c) => {
    const info = groupStore.getUserInfo(c.userId)
    const name = (info?.name || c.remark || c.displayName || '').toLowerCase()
    const account = (info?.account || c.account || '').toLowerCase()
    const userId = String(c.userId).toLowerCase()
    return name.includes(kw) || account.includes(kw) || userId.includes(kw)
  })
})

/** 已输入关键词且无匹配联系人：交给 MobileAsyncState 统一渲染空态 */
const showNoContactResult = computed(() => keyword.value.trim().length > 0 && filteredContacts.value.length === 0)
/** 无关键词且加载失败：展示错误态 + 重试，不能伪装成「暂无联系人」 */
const showContactsError = computed(
  () => !contactStore.isLoading && Boolean(contactStore.lastFriendError) && filteredContacts.value.length === 0
)

const createGroup = async () => {
  if (selectedList.value.length < 2) {
    showFeedback(t('mobile_chat_setting.create_group_need_two'), 'warning')
    return
  }

  try {
    const room = await matrixRoomCreationService.createRoom({
      invite: selectedList.value,
      is_direct: false,
      preset: Preset.PrivateChat,
      visibility: Visibility.Private
    })

    // 会话列表刷新走 single-flight，可能卡在首屏慢请求上；最多等 3 秒，
    // 超时后走下方从已创建 Room 构建会话的兜底，避免建群成功后界面一直无响应
    await Promise.race([chatStore.getSessionList(true), new Promise<void>((resolve) => setTimeout(resolve, 3000))])

    const resultRoomId = room?.roomId != null ? String(room.roomId) : undefined

    const matchedSession = chatStore.sessionList.find((session) => {
      const sessionRoomId = String(session.roomId)
      const sessionDetailId = session.detailId != null ? String(session.detailId) : undefined
      return (
        (resultRoomId !== undefined && sessionRoomId === resultRoomId) ||
        (resultRoomId !== undefined && (sessionDetailId === resultRoomId || sessionRoomId === resultRoomId))
      )
    })

    let targetRoomId = matchedSession?.roomId

    // D-04/D-09：Sliding Sync 尚未下发新房间时 sessionList 里查不到刚建的群，
    // 主动按已创建的 Room 构建会话并写入列表，避免「建群成功但列表不可见」。
    if (!targetRoomId && resultRoomId) {
      const createdRoom = matrixClientService.getRoom(resultRoomId)
      const detail = createdRoom ? matrixSessionService.buildSessionFromRoomPublic(createdRoom, null) : null
      if (detail) {
        const { detailId, account, ...sessionBase } = detail
        chatStore.addSession({
          ...sessionBase,
          ...(detailId === undefined ? {} : { detailId }),
          ...(account === undefined ? {} : { account })
        })
      }
      targetRoomId = resultRoomId
    }

    if (targetRoomId) {
      globalStore.updateCurrentSessionRoomId(targetRoomId)
      await Promise.all([groupStore.addGroupDetail(targetRoomId), groupStore.getGroupUserList(targetRoomId, true)])
    }

    resetCreateGroupState()
    showFeedback(t('mobile_chat_setting.create_group_success'), 'success')
  } catch (error) {
    showFeedback(t('mobile_chat_setting.create_group_failed'), 'error')
  }
}

const resetCreateGroupState = () => {
  selectedList.value = []
  keyword.value = ''
}
</script>

<style lang="scss" scoped>
:deep(.van-cell.van-field) {
  padding: 8px 12px;
  border-radius: var(--tjg-radius-2xl);
  background: var(--tjg-overlay-mobile-sheet);
}

:deep(.van-cell.van-field::after) {
  display: none;
}

:deep(.van-checkbox__label) {
  flex: 1;
}
</style>
