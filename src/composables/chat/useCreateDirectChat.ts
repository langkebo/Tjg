import { useI18n } from 'vue-i18n'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { matrixCryptoService } from '@/services/matrix/crypto/MatrixCryptoService'
import { matrixFriendService } from '@/services/matrix/friends/MatrixFriendService'
import { matrixClientService } from '@/services/matrix/MatrixClientService'
import { ensureRoomNormalForDirectChat, markRoomPrivate } from '@/services/matrix/privateChat/privateRoomRegistry'
import { matrixDirectMessageService } from '@/services/matrix/room/MatrixDirectMessageService'
import { matrixRoomActionFacade } from '@/services/matrix/room/RoomFacade'
import { loadDmPrivacyPreferences, resolveDmEncryption } from '@/services/matrix/user/dmPrivacyPreferences'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('CreateDirectChat')

export interface CreateDirectChatOptions {
  /** 创建前开关：勾选即为服务端可验证的私密房间（仅好友可用）。 */
  isPrivate?: boolean
  /** 对方是否为好友：只有好友才能创建带 com.hula.privacy 的私密房间。 */
  isFriend?: boolean
  /** 加密偏好；未传时按用户 DM 隐私偏好解析。 */
  encrypted?: boolean
}

/**
 * 统一建 DM 链路（桌面与移动端共用）。
 *
 * - 好友优先走服务端端点：服务端统一写 `m.room.encryption` / Megolm 轮换参数，
 *   私密房间还会合并写 `com.hula.privacy.is_private` 与 `history_visibility=invited`。
 * - 私密创建失败**不允许降级**：返回 null 并提示，避免产出「看起来私密」的房间。
 * - 普通 DM 在服务端不可用时按偏好回落客户端建聊（不涉及私密承诺）。
 */
export function useCreateDirectChat() {
  const { t } = useI18n()
  const { showFeedback } = useActionFeedback()

  const findPrivateEncryptedDm = async (userId: string): Promise<string | null> => {
    const client = matrixClientService.getClient()
    if (!client) return null
    const dmRooms = await matrixDirectMessageService.getDMRooms(false)
    for (const info of dmRooms) {
      const peerMatched = info.inviter === userId || info.invitees?.includes(userId)
      if (!peerMatched) continue
      const room = client.getRoom(info.roomId)
      if (!room?.currentState) continue
      const privacyContent = room.currentState.getStateEvents('com.hula.privacy', '')?.getContent?.() as
        | { is_private?: unknown }
        | undefined
      const encrypted = Boolean(room.currentState.getStateEvents('m.room.encryption', ''))
      if (privacyContent?.is_private === true && encrypted) return info.roomId
    }
    return null
  }

  const createEncryptedPrivateDm = async (userId: string): Promise<string | null> => {
    try {
      const newRoomId = await matrixDirectMessageService.createTrustedDm(userId)
      await matrixRoomActionFacade.setRoomPrivacy(newRoomId, true)
      try {
        await markRoomPrivate(newRoomId)
      } catch (err) {
        logger.warn(`新建私密会话登记表投影失败，等待下次同步: ${newRoomId}`, err)
      }
      return newRoomId
    } catch (err) {
      logger.error(`新建加密私密会话失败: ${userId}`, err)
      return null
    }
  }

  const createDirectChat = async (userId: string, options: CreateDirectChatOptions = {}): Promise<string | null> => {
    const isPrivate = options.isPrivate ?? false

    if (isPrivate) {
      if (!options.isFriend) {
        showFeedback(t('dm.create.private_requires_friend'), 'error')
        return null
      }
      // 已有加密私密会话直接复用，避免无权限升级普通 DM 时重复新建私密房间。
      const existingPrivateRoomId = await findPrivateEncryptedDm(userId)
      if (existingPrivateRoomId) {
        try {
          await markRoomPrivate(existingPrivateRoomId)
        } catch (err) {
          logger.warn(`私密房间登记表投影失败，等待下次同步: ${existingPrivateRoomId}`, err)
        }
        return existingPrivateRoomId
      }
      const roomId = await matrixFriendService.createFriendDmRoom(userId, { isPrivate: true })
      if (!roomId) {
        // 私密承诺依赖服务端状态写入，失败必须显式失败，禁止回落成假私密房。
        showFeedback(t('dm.create.private_failed'), 'error')
        return null
      }
      // C-08：服务端 createFriendDmRoom 复用了已有普通 DM（!pliDT...）时不会补写
      // 加密与 com.hula.privacy，这里对「已存在于本地的未加密房间」补齐加密并等待生效，
      // 再写服务端私密标记；新建房间的加密/隐私由服务端建聊配置一次写入，不重复覆盖。
      try {
        // 不能以 localRoom 是否存在作为跳过条件：复用已有会话时房间可能尚未进入本地 sync 缓存
        let encryptionState = await matrixCryptoService.getRoomEncryptionState(roomId)
        for (let attempt = 0; attempt < 3 && encryptionState === 'unknown'; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 300))
          encryptionState = await matrixCryptoService.getRoomEncryptionState(roomId)
        }
        if (encryptionState !== 'encrypted') {
          await matrixCryptoService.enableEncryption(roomId)
          let effective = false
          for (let attempt = 0; attempt < 5; attempt++) {
            if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000))
            if ((await matrixCryptoService.getRoomEncryptionState(roomId)) === 'encrypted') {
              effective = true
              break
            }
          }
          if (!effective) {
            logger.warn(`私密会话加密已提交但本地状态未生效: ${roomId}`)
          }
        }
        await matrixRoomActionFacade.setRoomPrivacy(roomId, true)
      } catch (err) {
        // 既有普通 DM 可能由对方创建，当前用户无权限补写 m.room.encryption；
        // 不能退化成「有私密标记但未加密」的假私密房，改为新建加密私密会话。
        logger.warn(`升级既有会话为私密失败，改用新建加密私密会话: ${roomId}`, err)
        const fallbackRoomId = await createEncryptedPrivateDm(userId)
        if (!fallbackRoomId) {
          showFeedback(t('dm.create.private_failed'), 'error')
        }
        return fallbackRoomId
      }
      try {
        await markRoomPrivate(roomId)
      } catch (err) {
        // registry 只是可重建的离线投影：投影失败不回滚已生效的服务端私密状态。
        logger.warn(`私密房间登记表投影失败，等待下次同步: ${roomId}`, err)
      }
      return roomId
    }

    if (options.isFriend) {
      const roomId = await matrixFriendService.createFriendDmRoom(userId, { isPrivate: false })
      if (roomId) {
        // 历史误标私密的好友 DM 会被服务端原样复用（不清理 is_private），
        // 普通发起私聊前先解除私密标记，避免落到密码门禁。
        await ensureRoomNormalForDirectChat(roomId)
        return roomId
      }
    }

    const shouldEncrypt = resolveDmEncryption(options.encrypted, loadDmPrivacyPreferences())
    const roomId = await matrixDirectMessageService.getOrCreateDmRoom(userId, shouldEncrypt)
    await ensureRoomNormalForDirectChat(roomId)
    return roomId
  }

  return { createDirectChat }
}
