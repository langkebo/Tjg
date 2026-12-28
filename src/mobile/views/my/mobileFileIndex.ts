import { MessageStatusEnum, MsgEnum } from '@/enums'
import type { MessageType } from '@/stores/domains/chat/chat/types'

export interface IndexedMobileFile {
  id: string
  name: string
  type: string
  size: number
  time: number
  mxcUrl: string
  /** 来源房间（远端扫描结果携带；本地消息汇总可缺省） */
  roomId?: string
}

function toFileType(msgType: MsgEnum): string | null {
  switch (msgType) {
    case MsgEnum.IMAGE:
      return 'image'
    case MsgEnum.VIDEO:
      return 'video'
    case MsgEnum.VOICE:
      return 'audio'
    case MsgEnum.FILE:
      return 'document'
    default:
      return null
  }
}

/**
 * 汇总各会话消息中的媒体/文件（按消息 id 去重、发送时间倒序）。
 *
 * F-21：`chatMessageListByRoomId` 是 `(roomId) => MessageType[]` 的 getter，
 * 之前用 `Object.values(getter)` 取到的是函数本身，列表恒为空；必须按会话
 * roomId 逐个取消息。
 */
export function collectMobileFiles(
  messagesByRoom: ReadonlyArray<ReadonlyArray<MessageType>>,
  removedIds: ReadonlySet<string>
): IndexedMobileFile[] {
  const result: IndexedMobileFile[] = []
  const seen = new Set<string>()
  for (const messages of messagesByRoom) {
    for (const item of messages ?? []) {
      const msg = item.message
      if (!msg?.id || seen.has(msg.id)) continue
      if (msg.status === MessageStatusEnum.FAILED || removedIds.has(msg.id)) continue

      const type = toFileType(msg.type)
      if (!type) continue
      seen.add(msg.id)
      result.push({
        id: msg.id,
        name: msg.body.fileName || msg.body.body || msg.body.content || msg.id,
        type,
        size: msg.body.size ?? 0,
        time: msg.sendTime,
        mxcUrl: msg.body.url ?? ''
      })
    }
  }
  return result.sort((a, b) => b.time - a.time)
}

/** 合并多路媒体来源：按 id 去重、时间倒序（保持各来源内部顺序稳定） */
export function mergeMobileFiles(...sources: ReadonlyArray<ReadonlyArray<IndexedMobileFile>>): IndexedMobileFile[] {
  const seen = new Set<string>()
  const merged: IndexedMobileFile[] = []
  for (const source of sources) {
    for (const file of source) {
      if (seen.has(file.id)) continue
      seen.add(file.id)
      merged.push(file)
    }
  }
  return merged.sort((a, b) => b.time - a.time)
}
