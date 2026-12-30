import { type MessageStatusEnum, type MsgEnum, NotificationTypeEnum } from '@/enums'
import { isAppBackgrounded } from '@/utils/appForegroundState'
import { resolveActiveChatRouteState } from './messageActiveChatRoute'
import { clearRedundantMessages } from './messageCacheMutations'
import { applyPushSessionState } from './messageInsertSessionUpdate'
import type { MessageMutationsDeps } from './messageMutationsDeps'
import { dispatchMessageNotificationForRoute } from './messageNotificationDispatch'
import { resolveSessionPreviewText } from './sessionPreviewText'
import { type MessageType, ROOM_MESSAGE_CACHE_LIMIT } from './types'

/**
 * 消息写入类操作：插入、更新、删除与清空。
 * 从 `messageMutations.ts` 拆出（原文件 564 行）。
 */
export const createMessageInsertMutations = (deps: MessageMutationsDeps) => {
  const {
    route,
    userStore,
    groupStore,
    globalStore,
    sessionStore,
    messageMap,
    sortedMessageKeys,
    replyMapping,
    messageOptions,
    newMsgCount,
    currentMessageMap,
    currentMessageOptions,
    currentReplyMap,
    currentMsgReply,
    ensureSortedMessageState,
    setSortedMessageKeys,
    findMessageInsertIndex,
    getLastMessageByRoomId,
    setMessageRoomIndex,
    deleteMessageRoomIndex,
    rebuildMessageRoomIndex,
    findRoomIdByMsgId,
    removeReplyReferences,
    upsertReplyReference,
    syncReplyReference,
    migrateReplyTargetReferences
  } = deps

  const pushMsg = async (msg: MessageType, options: { isActiveChatView?: boolean; activeRoomId?: string } = {}) => {
    // 防御性归一化：确保 fromUser 始终有有效结构
    if (!msg.fromUser || typeof msg.fromUser !== 'object') {
      msg.fromUser = { uid: '', username: '', avatar: '' }
    }
    msg.fromUser.uid = msg.fromUser.uid ?? ''

    if (!msg.message.id) {
      msg.message.id = `${msg.message.roomId}_${msg.message.sendTime}_${msg.fromUser.uid || 'unknown'}`
    }
    const messageKey = msg.message.id

    let roomMessages = messageMap[msg.message.roomId]
    if (!roomMessages) {
      roomMessages = {}
      messageMap[msg.message.roomId] = roomMessages
    }

    // 幂等性检查：如果消息已存在且不是自己发送的更新状态，直接忽略
    const existedMsg = roomMessages[messageKey]
    if (existedMsg) {
      // 允许发送过程中的状态更新（如：发送中 -> 成功）
      if (existedMsg.message.sendTime === msg.message.sendTime) {
        return
      }
    }

    roomMessages[messageKey] = msg
    setMessageRoomIndex(messageKey, msg.message.roomId)
    syncReplyReference(msg.message.roomId, messageKey, msg)

    // 二分查找插入，维持有序性
    ensureSortedMessageState(msg.message.roomId)

    if (!existedMsg) {
      const keys = sortedMessageKeys[msg.message.roomId]
      const low = findMessageInsertIndex(msg.message.roomId, messageKey)
      keys.splice(low, 0, messageKey)
    }

    const activeChatRoute = resolveActiveChatRouteState(route?.path, globalStore.currentSessionRoomId)
    const targetRoomId = options.activeRoomId ?? activeChatRoute.targetRoomId
    let isActiveChatView = options.isActiveChatView
    if (isActiveChatView === undefined) {
      isActiveChatView = activeChatRoute.hasChatRoute && targetRoomId === msg.message.roomId
    }

    const cacheUser = groupStore.getUserInfo(msg.fromUser?.uid ?? '')
    const session = await applyPushSessionState({
      msg,
      existedMsg,
      isActiveChatView,
      targetRoomId,
      userStore,
      groupStore,
      sessionStore
    })

    // 前台停留在该会话时立即补发已读回执，避免服务端 unread_count 在下次同步把角标写回。
    const isSelfMessage = msg.fromUser?.uid === userStore.userInfo?.uid
    if (isActiveChatView && msg.message.roomId === targetRoomId && !isSelfMessage && !isAppBackgrounded()) {
      void sessionStore.markSessionRead(msg.message.roomId)
    }
    dispatchMessageNotificationForRoute({
      msg,
      routePath: route?.path,
      fallbackRoomId: globalStore.currentSessionRoomId,
      activeRoomId: targetRoomId,
      isActiveChatView,
      currentUserId: userStore.userInfo?.uid,
      cacheUserName: cacheUser?.name,
      isRoomMuted: session?.muteNotification === NotificationTypeEnum.NOT_DISTURB
    })

    if (!isActiveChatView || msg.message.roomId !== targetRoomId) {
      clearRedundantMessages(deps, msg.message.roomId, ROOM_MESSAGE_CACHE_LIMIT)
    }
  }

  /**
   * 已存在的消息在内容回填后补发系统通知（如加密占位消息解密完成）。
   * 与 pushMsg 共用同一通知分发路径，去重由分发层按 roomId:messageId 保证。
   */
  const notifyMessage = (msgId: string, roomId?: string) => {
    const resolvedRoomId =
      (roomId && messageMap[roomId]?.[msgId] ? roomId : undefined) ??
      (messageMap[globalStore.currentSessionRoomId]?.[msgId] ? globalStore.currentSessionRoomId : undefined) ??
      findRoomIdByMsgId(msgId)
    if (!resolvedRoomId) return
    const msg = messageMap[resolvedRoomId]?.[msgId]
    if (!msg) return
    dispatchMessageNotificationForRoute({
      msg,
      routePath: route?.path,
      fallbackRoomId: globalStore.currentSessionRoomId,
      currentUserId: userStore.userInfo?.uid,
      cacheUserName: groupStore.getUserInfo(msg.fromUser?.uid ?? '')?.name,
      isRoomMuted: sessionStore.getSession(resolvedRoomId)?.muteNotification === NotificationTypeEnum.NOT_DISTURB
    })
  }
  const updateMsg = ({
    msgId,
    status,
    newMsgId,
    body,
    type,
    isBadEncrypted,
    uploadProgress,
    timeBlock,
    roomId,
    isBurning,
    isBurned,
    burnRemainingSeconds,
    burnAfterRead
  }: {
    msgId: string
    status?: MessageStatusEnum
    newMsgId?: string
    body?: Record<string, unknown>
    type?: MsgEnum
    isBadEncrypted?: boolean
    uploadProgress?: number
    timeBlock?: number
    roomId?: string
    isBurning?: boolean
    isBurned?: boolean
    // 显式允许 undefined：调用方把消息上的可选字段直接透传过来，
    // exactOptionalPropertyTypes 下 `?: number` 不接受显式 undefined。
    burnRemainingSeconds?: number | undefined
    burnAfterRead?: boolean | undefined
  }) => {
    const resolvedRoomId =
      (roomId && messageMap[roomId]?.[msgId] ? roomId : undefined) ??
      (messageMap[globalStore.currentSessionRoomId]?.[msgId] ? globalStore.currentSessionRoomId : undefined) ??
      findRoomIdByMsgId(msgId)

    if (!resolvedRoomId) return
    const roomMessages = messageMap[resolvedRoomId]
    if (!roomMessages) return

    const msg = roomMessages[msgId]
    if (!msg) return
    const previousMessageId = msg.message.id

    if (status !== undefined) {
      msg.message.status = status
    }
    // Fix 4: 支持 burn 状态字段更新，驱动 BurnMessage 组件的倒计时生命周期
    if (isBurning !== undefined) {
      msg.message.isBurning = isBurning
    }
    if (isBurned !== undefined) {
      msg.message.isBurned = isBurned
    }
    if (burnRemainingSeconds !== undefined) {
      msg.message.burnRemainingSeconds = burnRemainingSeconds
    }
    // 服务端事件确认焚毁属性后回填本地回显，保证倒计时/焚毁标识与对端一致
    if (burnAfterRead !== undefined) {
      msg.message.burnAfterRead = burnAfterRead
    }
    if (timeBlock !== undefined) {
      msg.timeBlock = timeBlock
    }
    if (body) {
      const previousBody =
        typeof msg.message.body === 'object' && msg.message.body !== null
          ? (msg.message.body as Record<string, unknown>)
          : undefined
      if (previousBody && previousBody.url === body.url) {
        // 发送成功回填或同步回显不含本机落盘字段，url 未变时保留缩略图/本地文件路径，
        // 否则已显示的本地图片会被清掉并退回未鉴权的远端直连地址（表现为破图）
        const nextBody = { ...body }
        if (nextBody.thumbnailPath === undefined && previousBody.thumbnailPath !== undefined) {
          nextBody.thumbnailPath = previousBody.thumbnailPath
        }
        if (nextBody.localPath === undefined && previousBody.localPath !== undefined) {
          nextBody.localPath = previousBody.localPath
        }
        msg.message.body = nextBody
      } else {
        msg.message.body = body
      }
    }
    // 解密成功回填：类型可能从 TEXT 变为图片/文件等真实类型，需同步更新
    if (type !== undefined) {
      msg.message.type = type
    }
    // 解密失败标记：重试成功后置 false，渲染层据此移出「无法解密」卡片
    if (isBadEncrypted !== undefined) {
      msg.message.isBadEncrypted = isBadEncrypted
    }

    const nextMsgId = newMsgId ?? msg.message.id
    if (newMsgId) {
      msg.message.id = newMsgId
    }

    if (uploadProgress !== undefined) {
      roomMessages[nextMsgId] = { ...msg, uploadProgress }
    } else {
      // messageMap 是 shallowReactive：只改 status 不重建房间映射，视图收不到更新（失败重试入口就不出现）。
      roomMessages[nextMsgId] = { ...msg }
    }
    setMessageRoomIndex(nextMsgId, resolvedRoomId)
    messageMap[resolvedRoomId] = { ...roomMessages }

    removeReplyReferences(resolvedRoomId, previousMessageId)
    if (newMsgId && previousMessageId !== newMsgId) {
      migrateReplyTargetReferences(resolvedRoomId, previousMessageId, newMsgId)
      removeReplyReferences(resolvedRoomId, newMsgId)
    }
    upsertReplyReference(resolvedRoomId, nextMsgId, roomMessages[nextMsgId])

    if (newMsgId && msgId !== newMsgId) {
      delete roomMessages[msgId]
      deleteMessageRoomIndex(msgId)
      if (sortedMessageKeys[resolvedRoomId]) {
        setSortedMessageKeys(
          resolvedRoomId,
          sortedMessageKeys[resolvedRoomId].filter((id) => id !== msgId)
        )

        if (!sortedMessageKeys[resolvedRoomId].includes(newMsgId)) {
          const keys = sortedMessageKeys[resolvedRoomId]
          const low = findMessageInsertIndex(resolvedRoomId, newMsgId)
          keys.splice(low, 0, newMsgId)
        }
      }
      messageMap[resolvedRoomId] = { ...roomMessages }
    }
  }

  const syncSessionPreviewAfterDelete = (roomId: string) => {
    if (!roomId || !sessionStore.getSession(roomId)) return
    const last = getLastMessageByRoomId(roomId)
    const nextText = last?.message.body?.content || last?.message.body?.body || ''
    sessionStore.updateSession(roomId, { text: resolveSessionPreviewText(roomId, nextText) })
  }

  const deleteMsg = (msgId: string, roomId?: string) => {
    const currentRoomId = globalStore.currentSessionRoomId
    if (currentMessageMap.value && msgId in currentMessageMap.value) {
      delete currentMessageMap.value[msgId]
      deleteMessageRoomIndex(msgId)
      removeReplyReferences(currentRoomId, msgId)
      if (sortedMessageKeys[currentRoomId]) {
        setSortedMessageKeys(
          currentRoomId,
          sortedMessageKeys[currentRoomId].filter((id) => id !== msgId)
        )
      }
      syncSessionPreviewAfterDelete(currentRoomId)
      return
    }

    // 跨房间删除：焚毁消息可能在用户当前未打开的会话里到期，
    // 只清 currentMessageMap 会让其他房间的副本残留到下次重载。
    const targetRoomId = (roomId && messageMap[roomId]?.[msgId] ? roomId : undefined) ?? findRoomIdByMsgId(msgId)
    if (!targetRoomId || !messageMap[targetRoomId]?.[msgId]) return

    const roomMessages = { ...messageMap[targetRoomId] }
    delete roomMessages[msgId]
    messageMap[targetRoomId] = roomMessages
    deleteMessageRoomIndex(msgId)
    removeReplyReferences(targetRoomId, msgId)
    if (sortedMessageKeys[targetRoomId]) {
      setSortedMessageKeys(
        targetRoomId,
        sortedMessageKeys[targetRoomId].filter((id) => id !== msgId)
      )
    }
    syncSessionPreviewAfterDelete(targetRoomId)
  }

  /**
   * 按「当前仍可见的消息」重算各房间会话摘要（D-57）。
   *
   * 纯黑名单路径（`markEventBurned` / `markEventLocallyDeleted` / 清空历史水位）
   * 只驱动可见性过滤，不走 `deleteMsg`，`session.text` 与 `tjg-room-list-item__preview`
   * 会残留在旧正文上。这里按已加载房间逐个回退到最新一条仍可见的消息，
   * 与 `deleteMsg` 后的回退口径一致（私密房经 `resolveSessionPreviewText` 保持遮蔽）。
   *
   * @returns 实际刷新的房间数
   */
  const syncSessionPreviewFromVisibleMessages = (): number => {
    let synced = 0
    for (const roomId of Object.keys(messageMap)) {
      if (!roomId || !sessionStore.getSession(roomId)) continue
      const last = getLastMessageByRoomId(roomId)
      const nextText = last?.message.body?.content || last?.message.body?.body || ''
      sessionStore.updateSession(roomId, { text: resolveSessionPreviewText(roomId, nextText) })
      synced += 1
    }
    return synced
  }

  const clearRoomMessages = (roomId: string) => {
    if (!roomId) return

    if (messageMap[roomId]) {
      messageMap[roomId] = {}
    }
    rebuildMessageRoomIndex(roomId)
    replyMapping[roomId] = {}

    setSortedMessageKeys(roomId, [])

    const defaultOptions = {
      isLast: true,
      isLoading: false,
      cursor: '',
      hasLoadedOnce: false
    }

    if (globalStore.currentSessionRoomId === roomId) {
      currentMessageOptions.value = defaultOptions
      currentReplyMap.value = {}
      currentMsgReply.value = {}
    } else {
      messageOptions[roomId] = defaultOptions
    }

    newMsgCount[roomId] = { count: 0, isStart: false }
  }

  return {
    pushMsg,
    notifyMessage,
    updateMsg,
    deleteMsg,
    syncSessionPreviewFromVisibleMessages,
    clearRoomMessages
  }
}
