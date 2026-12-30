import { computed, ref, shallowRef, triggerRef } from 'vue'
import {
  type Friend,
  type FriendStatus,
  matrixFriendOperations,
  matrixFriendService,
  streamFriendsPages
} from '@/services/matrix/friends/MatrixFriendService'
import { matrixDirectMessageService } from '@/services/matrix/room/MatrixDirectMessageService'
import { matrixPresenceService } from '@/services/matrix/user/MatrixPresenceService'
import { createLogger } from '@/utils/Logger'
import { dmRoomToContact, friendsToContacts, friendToContact, normalizeFriendStatus } from './mappers'
import * as pm from './presenceMerge'
import type { FriendListErrorState, MatrixContact } from './types'

const logger = createLogger('ContactStore.List')

type ContactsListContext = {
  ensureFriendServicesReady: () => Promise<void>
}

/**
 * 好友列表模块：联系人加载/缓存、好友事件处理、备注/显示名/状态变更、
 * presence 更新、筛选与分类 getter、好友列表错误状态。
 */
export function createContactsList(ctx: ContactsListContext) {
  const { ensureFriendServicesReady } = ctx

  const contactsList = shallowRef<MatrixContact[]>([])
  const isLoading = ref(false)
  const contactsOptions = ref({ isLast: false, isLoading: false, cursor: '' })
  const friendFilter = ref<FriendStatus | 'all'>('all')
  const lastFriendError = ref<FriendListErrorState | null>(null)

  const filteredContacts = computed(() => {
    if (friendFilter.value === 'all') {
      return contactsList.value
    }
    return contactsList.value.filter((c) => c.friendStatus === friendFilter.value)
  })

  const favoriteContacts = computed(() => contactsList.value.filter((c) => c.friendStatus === 'favorite'))
  const blockedContacts = computed(() => contactsList.value.filter((c) => c.friendStatus === 'blocked'))

  const resolveFriendErrorMessage = (err: unknown, fallback: string) => {
    if (err instanceof Error && err.message.trim()) {
      return err.message
    }

    if (typeof err === 'string' && err.trim()) {
      return err
    }

    return fallback
  }

  const setFriendListError = (source: FriendListErrorState['source'], err: unknown, fallback: string) => {
    lastFriendError.value = {
      source,
      message: resolveFriendErrorMessage(err, fallback)
    }
  }

  function handleFriendAdded(friend: Friend): void {
    const existingIndex = contactsList.value.findIndex((c) => c.userId === friend.user_id)
    const contact = friendToContact(friend)

    if (existingIndex >= 0) {
      contactsList.value[existingIndex] = pm.mergeContactPreservingPresence(contactsList.value[existingIndex], contact)
      triggerRef(contactsList)
    } else {
      contactsList.value.push(contact)
      triggerRef(contactsList)
    }
  }

  function handleFriendRemoved(userId: string): void {
    contactsList.value = contactsList.value.filter((c) => c.userId !== userId)
  }

  function handleFriendUpdated(friend: Friend): void {
    const index = contactsList.value.findIndex((c) => c.userId === friend.user_id)
    if (index >= 0) {
      const contact = friendToContact(friend)
      contactsList.value[index] = pm.mergeContactPreservingPresence(contactsList.value[index], contact)
      triggerRef(contactsList)
    }
  }

  /** 过滤服务端已删除/停用的幽灵账号；presence 校验失败时**保留原列表**。 */
  async function filterGhostContacts(contacts: MatrixContact[]): Promise<MatrixContact[]> {
    const candidateUserIds = contacts.map((c) => c.userId).filter((id): id is string => !!id)
    if (candidateUserIds.length === 0) return contacts
    try {
      const presences = await matrixPresenceService.getBatchPresence(candidateUserIds)
      const notFoundIds = new Set(presences.filter((p) => p.notFound).map((p) => p.user_id))
      if (notFoundIds.size === 0) return contacts
      const kept = contacts.filter((c) => !notFoundIds.has(c.userId))
      logger.info(`[ContactStore] 已过滤 ${contacts.length - kept.length} 个不存在的联系人`)
      return kept
    } catch (err) {
      logger.warn(`[ContactStore] 批量校验联系人存在性失败，保留原列表: ${err}`)
      return contacts
    }
  }

  /** 用批量 presence 的最新 status_msg 覆盖联系人签名；合并列表会保留旧 presence，需在最终列表上二次刷新。 */
  async function refreshContactStatuses(contacts: MatrixContact[]): Promise<MatrixContact[]> {
    const candidateUserIds = contacts.map((c) => c.userId).filter((id): id is string => !!id)
    if (candidateUserIds.length === 0) return contacts
    try {
      const presences = await matrixPresenceService.getBatchPresence(candidateUserIds)
      const presenceByUserId = new Map(presences.map((p) => [p.user_id, p]))
      return contacts.map((contact) => {
        const presence = contact.userId ? presenceByUserId.get(contact.userId) : undefined
        if (!presence) return contact
        const nextStatus = presence.status_msg ?? ''
        if (nextStatus === (contact.statusMessage ?? '')) return contact
        return { ...contact, statusMessage: nextStatus }
      })
    } catch (err) {
      logger.warn(`[ContactStore] 刷新联系人签名失败，保留原值: ${err}`)
      return contacts
    }
  }

  /** 加载联系人（**首页 + 逐页补齐**）：首页一到就结束 loading，剩余页增量合并；列表以服务端结果为准重建。 */
  async function loadContacts(): Promise<void> {
    isLoading.value = true
    lastFriendError.value = null
    try {
      await ensureFriendServicesReady()
      // DM 房间与特别关注只取一次，逐页复用
      const dmRoomInfos = await matrixDirectMessageService.getDmRoomInfos(false)
      const specialFriends = await matrixFriendService.getSpecialFriends()

      let firstPage = true
      const serverFriends: MatrixContact[] = []
      // 失败语义：真实失败由生成器**抛出**（走下方 catch）；「客户端未就绪」只返回空页
      for await (const page of streamFriendsPages()) {
        const pageContacts = await filterGhostContacts(friendsToContacts(page.friends, dmRoomInfos, specialFriends))
        serverFriends.push(...pageContacts)
        // 用服务端分页结果重建（保留在线态），不能把旧列表并回 next，否则已移除好友会永久残留（D-11）
        const dmEntries = contactsList.value.filter(pm.isDmOnlyContact)
        contactsList.value = pm.mergeContactListPreservingPresence(contactsList.value, [...dmEntries, ...serverFriends])

        if (firstPage) {
          firstPage = false
          isLoading.value = false
          logger.info(`[ContactStore] 首页联系人已渲染: ${contactsList.value.length} 个（后续页继续补齐）`)
        }
      }

      // 只有会话、不是好友的联系人：等分页结束再补，避免把「第 2 页的好友」先建成非好友条目
      const friendIds = new Set(serverFriends.map((c) => c.userId))
      const dmOnly = dmRoomInfos
        .map((dmRoom) => ({ dmRoom, partnerId: dmRoom.invitees[0] || dmRoom.inviter || '' }))
        .filter(({ partnerId }) => partnerId && !friendIds.has(partnerId))
        .map(({ dmRoom, partnerId }) => dmRoomToContact(dmRoom, partnerId, specialFriends))
      const keptDmOnly = dmOnly.length > 0 ? await filterGhostContacts(dmOnly) : []
      contactsList.value = await refreshContactStatuses(
        pm.mergeContactListPreservingPresence(contactsList.value, [...keptDmOnly, ...serverFriends])
      )

      logger.info(`[ContactStore] 加载联系人成功: ${contactsList.value.length} 个`)
    } catch (err) {
      logger.error(`[ContactStore] 加载联系人失败: ${err}`)
      // 客户端未初始化是暂时状态；已有数据时静默降级（不把已渲染的列表打成错误态）
      if (String(err).includes('客户端未初始化') || contactsList.value.length > 0) return
      setFriendListError('contacts', err, '加载好友列表失败')
    } finally {
      isLoading.value = false
    }
  }

  async function getContactList(isFresh = false): Promise<void> {
    if (isFresh) {
      contactsOptions.value.cursor = ''
      contactsOptions.value.isLast = false
    }
    await loadContacts()
  }

  async function removeFromContacts(userId: string): Promise<boolean> {
    try {
      if (await matrixFriendService.isFriend(userId)) {
        await matrixFriendOperations.removeFriend(userId)
      }
      contactsList.value = contactsList.value.filter((c) => c.userId !== userId)
      logger.info(`[ContactStore] 移除联系人成功: ${userId}`)
      return true
    } catch (err) {
      logger.error(`[ContactStore] 移除联系人失败: ${err}`)
      return false
    }
  }

  async function onDeleteFriend(uid: string): Promise<void> {
    await removeFromContacts(uid)
  }

  async function setFriendNote(userId: string, note: string): Promise<boolean> {
    try {
      await matrixFriendOperations.setFriendNote(userId, note)
      // 只写 note：remark 是备注名，改笔记不该把它覆盖掉
      contactsList.value = contactsList.value.map((c) => (c.userId === userId ? { ...c, note } : c))
      logger.info(`[ContactStore] 设置好友备注成功: ${userId}`)
      return true
    } catch (err) {
      logger.error(`[ContactStore] 设置好友备注失败: ${err}`)
      return false
    }
  }

  async function setFriendDisplayName(userId: string, displayName: string): Promise<boolean> {
    try {
      await matrixFriendOperations.setFriendDisplayName(userId, displayName)
      contactsList.value = contactsList.value.map((c) => (c.userId === userId ? { ...c, remark: displayName } : c))
      logger.info(`[ContactStore] 设置好友显示名成功: ${userId}`)
      return true
    } catch (err) {
      logger.error(`[ContactStore] 设置好友显示名失败: ${err}`)
      return false
    }
  }

  async function setFriendStatus(userId: string, status: FriendStatus): Promise<boolean> {
    try {
      await matrixFriendOperations.setFriendStatus(userId, status)
      const contact = contactsList.value.find((c) => c.userId === userId)
      if (contact) {
        contact.friendStatus = normalizeFriendStatus(status)
        triggerRef(contactsList)
      }
      logger.info(`[ContactStore] 设置好友状态成功: ${userId} -> ${status}`)
      return true
    } catch (err) {
      // 服务端判定对方已不在好友列表（幽灵残留）：清掉本地行，避免继续对不存在的关系操作
      const message = err instanceof Error ? err.message : String(err)
      if (message.includes('not found in list')) {
        contactsList.value = contactsList.value.filter((c) => c.userId !== userId)
        logger.info(`[ContactStore] 好友已不在服务端列表，移除本地残留: ${userId}`)
      } else {
        logger.error(`[ContactStore] 设置好友状态失败: ${err}`)
      }
      return false
    }
  }

  function getContactByUserId(userId: string): MatrixContact | undefined {
    return contactsList.value.find((c) => c.userId === userId || c.userId === userId)
  }

  function updateContactPresence(
    userId: string,
    updates: Pick<MatrixContact, 'activeStatus' | 'lastOptTime'> &
      Partial<Pick<MatrixContact, 'presence' | 'statusMessage'>>
  ): boolean {
    const index = contactsList.value.findIndex((c) => c.userId === userId)
    if (index === -1) {
      return false
    }

    const current = contactsList.value[index]
    // 重复/心跳 presence 常携带与现值相同的字段：跳过写入与失效，
    // 否则一次无效事件会让好友列表整表克隆 + 重排 + 重渲染。
    const changed = Object.entries(updates).some(([key, value]) => Reflect.get(current, key) !== value)
    if (!changed) {
      return true
    }

    contactsList.value[index] = {
      ...current,
      ...updates
    }
    triggerRef(contactsList)
    return true
  }

  function isFriend(userId: string): Promise<boolean> {
    return matrixFriendService.isFriend(userId)
  }

  /**
   * 应用 profile_updates 推送的资料变更（昵称/头像），仅更新匹配联系人并保留 presence 等本地状态。
   */
  function updateContactsFromProfiles(
    updates: Record<string, { displayname?: string | null; avatar_url?: string | null }>
  ): void {
    let changed = false
    const next = contactsList.value.map((contact) => {
      const patch = updates[contact.userId]
      if (!patch) return contact
      const displayName = patch.displayname !== undefined ? (patch.displayname ?? null) : contact.displayName
      const avatarUrl = patch.avatar_url !== undefined ? (patch.avatar_url ?? null) : contact.avatarUrl
      if (displayName === contact.displayName && avatarUrl === contact.avatarUrl) return contact
      changed = true
      return { ...contact, displayName, avatarUrl }
    })
    if (changed) {
      contactsList.value = next
    }
  }

  /**
   * 从 FriendSyncState 中的 friends 增量更新联系人列表，
   * 避免每次 sync 事件触发全量 HTTP 请求。
   */
  function updateContactsFromFriends(friends: Friend[]): void {
    const existingMap = new Map(contactsList.value.map((c) => [c.userId, c]))
    const updated: MatrixContact[] = []
    const seenIds = new Set<string>()

    for (const friend of friends) {
      const existing = existingMap.get(friend.user_id)
      updated.push(pm.mergeSyncedFriendContact(existing, friendToContact(friend)))
      seenIds.add(friend.user_id)
    }

    // 只保留本地「非好友」联系人（DM-only 会话）；服务端已不存在的好友必须移除（D-11）
    for (const [userId, contact] of existingMap) {
      if (!seenIds.has(userId) && pm.isDmOnlyContact(contact)) {
        updated.push(contact)
      }
    }

    contactsList.value = updated
  }

  return {
    contactsList,
    isLoading,
    contactsOptions,
    friendFilter,
    lastFriendError,
    filteredContacts,
    favoriteContacts,
    blockedContacts,
    setFriendListError,
    handleFriendAdded,
    handleFriendRemoved,
    handleFriendUpdated,
    loadContacts,
    getContactList,
    removeFromContacts,
    onDeleteFriend,
    setFriendNote,
    setFriendDisplayName,
    setFriendStatus,
    getContactByUserId,
    updateContactsFromFriends,
    updateContactsFromProfiles,
    updateContactPresence,
    isFriend
  }
}
