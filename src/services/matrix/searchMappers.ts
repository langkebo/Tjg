import type { Room } from '@/services/matrix/sdk'
import type { RoomSearchResult } from './publicRoomsDirectory'

/** 将 SDK Room 映射为房间搜索结果（DM 判定与 MatrixRoomStoreAdapter 保持一致）。 */
export function toRoomSearchResult(room: Room, myUserId: string): RoomSearchResult {
  const member = room.getMember(myUserId)
  const isSpaceRoom = typeof room.isSpaceRoom === 'function' ? (room.isSpaceRoom() as boolean) : false
  const dmInviter = (room as Room & { getDMInviter?: () => string | undefined }).getDMInviter?.()
  return {
    roomId: room.roomId,
    roomName: room.name || room.roomId,
    avatarUrl: room.getMxcAvatarUrl() || undefined,
    memberCount: room.getJoinedMemberCount(),
    isJoined: member?.membership === 'join',
    isDirect: isSpaceRoom ? false : dmInviter !== undefined || room.getJoinedMembers().length <= 2
  }
}
