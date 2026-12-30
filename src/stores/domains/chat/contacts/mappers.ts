import { OnlineEnum } from '@/enums'
import type { Friend, FriendStatus } from '@/services/matrix/friends/MatrixFriendService'
import type { DmRoomInfo } from '@/services/matrix/room/MatrixDirectMessageService'
import type { MatrixContact } from './types'

/** 好友状态归一化：服务端 accepted 映射为 normal */
export const normalizeFriendStatus = (status?: FriendStatus): FriendStatus | undefined => {
  if (status === 'accepted') {
    return 'normal'
  }
  return status
}

export function friendToContact(friend: Friend): MatrixContact {
  const friendRecord = friend as Friend & {
    displayname?: string
    username?: string
    online?: boolean
    presence?: string
    last_active_ts?: number
  }
  const displayName = friend.display_name ?? friendRecord.displayname ?? friendRecord.username ?? null

  // 默认设为离线，等待 Matrix presence 同步后更新真实状态。
  // 后端 API 返回的 online/presence 字段可能不准确（如用户未登录但标记为 online），
  // 避免依赖可能错误的初始状态，让 presence 同步机制来决定真实在线状态。
  const activeStatus = OnlineEnum.OFFLINE

  const lastOptTime = friend.since ?? friendRecord.last_active_ts ?? Date.now()

  return {
    userId: friend.user_id,
    displayName,
    avatarUrl: friend.avatar_url ?? null,
    account: friend.user_id.split(':')[0].replace(/^@/, ''),
    activeStatus,
    // 备注名 = 我给他起的名字（后端 display_name）；note 是独立的自由文本，不能混用
    remark: friend.display_name ?? '',
    lastOptTime,
    hideMyPosts: false,
    hideTheirPosts: false,
    friendStatus: normalizeFriendStatus(friend.status as FriendStatus | undefined),
    isDmOnly: false,
    since: lastOptTime,
    note: friend.note,
    directRoomId: friend.dm_room_id
  }
}

/** 好友（一页）→ 联系人条目：补 DM 房间与特别关注（`dmRoomInfos`/`specialFriends` 逐页复用）。 */
export function friendsToContacts(
  friends: Friend[],
  dmRoomInfos: DmRoomInfo[],
  specialFriends: string[]
): MatrixContact[] {
  return friends.map((friend: Friend) => {
    const dmRoom = dmRoomInfos.find(
      (r: DmRoomInfo) => r.invitees.includes(friend.user_id) || r.inviter === friend.user_id
    )
    const isSpecial = specialFriends.includes(friend.user_id)
    return {
      ...friendToContact(friend),
      directRoomId: dmRoom?.roomId ?? friend.dm_room_id,
      friendStatus: isSpecial ? 'favorite' : normalizeFriendStatus(friend.status as FriendStatus | undefined)
    }
  })
}

/** DM 房间 → 联系人条目（对方不是好友，仅有会话）。 */
export function dmRoomToContact(dmRoom: DmRoomInfo, partnerId: string, specialFriends: string[]): MatrixContact {
  const isSpecial = specialFriends.includes(partnerId)
  return {
    userId: partnerId,
    displayName: dmRoom.name ?? null,
    avatarUrl: dmRoom.avatarUrl ?? null,
    account: partnerId.split(':')[0],
    activeStatus: OnlineEnum.OFFLINE,
    remark: '',
    lastOptTime: dmRoom.lastMessage?.timestamp ?? Date.now(),
    hideMyPosts: false,
    hideTheirPosts: false,
    directRoomId: dmRoom.roomId,
    friendStatus: isSpecial ? ('favorite' as FriendStatus) : undefined,
    isDmOnly: true
  }
}
