export interface MatrixProfile {
  userId: string
  displayname?: string | undefined
  avatarUrl?: string | undefined
}

/** MSC4204 profile_updates 扩展中的单个用户资料载荷。 */
export interface ProfileUpdatePayload {
  displayname?: string | null
  avatar_url?: string | null
  updated_ts?: number
}

/** MSC4204 profile_updates 扩展响应载荷；值为 null 表示 LEFT_ROOM。 */
export interface ProfileUpdatesPayload {
  users?: Record<string, ProfileUpdatePayload | null>
}
