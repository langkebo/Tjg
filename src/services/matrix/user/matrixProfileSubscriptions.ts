import { createLogger } from '@/utils/Logger'

const logger = createLogger('MatrixProfile')

export type UserProfilePatch = {
  displayname?: string | null
  avatar_url?: string | null
}

export type UserProfileListener = (updates: Record<string, UserProfilePatch>) => void

/** MSC4204 profile_updates 的用户级资料订阅总线（供联系人等非房间场景使用）。 */
export class UserProfileUpdateBus {
  private listeners = new Set<(updates: Record<string, UserProfilePatch>) => void>()

  /** 订阅用户资料变更，返回取消订阅函数。 */
  on(listener: UserProfileListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 向所有订阅者广播资料变更，单个回调失败不影响其余订阅者。 */
  emit(updates: Record<string, UserProfilePatch>): void {
    for (const listener of this.listeners) {
      try {
        listener(updates)
      } catch (err) {
        logger.warn('[MatrixProfile] profile_updates 用户资料订阅回调失败', err)
      }
    }
  }
}
