import type { IContent, Room, RoomMember } from '@/services/matrix/sdk'
import { Direction, EventType, MatrixEvent } from '../sdk'

/**
 * 将最新昵称/头像写回成员状态事件（本地合成 m.room.member）；无变化返回 false。
 */
export function applyMemberProfileState(
  room: Room,
  member: RoomMember,
  nextDisplayName: string,
  nextAvatarUrl?: string,
  force = false
): boolean {
  const currentAvatarUrl = member.getMxcAvatarUrl() || undefined
  if (!force && nextDisplayName === member.rawDisplayName && nextAvatarUrl === currentAvatarUrl) {
    return false
  }

  const existingContent: IContent = member.events.member?.getContent() ?? {}
  const nextContent: IContent = {
    ...existingContent,
    membership: existingContent.membership || member.membership || 'join',
    displayname: nextDisplayName
  }
  if (nextAvatarUrl) {
    nextContent.avatar_url = nextAvatarUrl
  } else {
    delete nextContent.avatar_url
  }

  const refreshEvent = new MatrixEvent({
    type: EventType.RoomMember,
    room_id: room.roomId,
    state_key: member.userId,
    sender: member.userId,
    event_id: `$local-profile-refresh-${member.userId}-${Date.now()}`,
    origin_server_ts: Date.now(),
    content: nextContent
  })
  room.getLiveTimeline().getState(Direction.Forward)?.setStateEvents([refreshEvent])
  return true
}
