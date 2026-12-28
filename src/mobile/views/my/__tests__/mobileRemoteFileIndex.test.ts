import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoomFileEntry } from '@/services/matrix/room/timelineFileOutcomes'
import { mergeMobileFiles } from '../mobileFileIndex'
import { loadMobileRemoteFiles, mapRoomFileEntries } from '../mobileRemoteFileIndex'

const { getRoomFilesMock } = vi.hoisted(() => ({ getRoomFilesMock: vi.fn() }))

vi.mock('@/services/matrix/room/TimelineService', () => ({
  matrixRoomTimelineService: { getRoomFiles: getRoomFilesMock }
}))

const entry = (eventId: string, kind: RoomFileEntry['kind'], timestamp: number, name = ''): RoomFileEntry => ({
  eventId,
  sender: '@u:hs',
  timestamp,
  url: `mxc://hs/${eventId}`,
  httpUrl: `https://hs/_matrix/media/${eventId}`,
  name,
  size: 12,
  mimeType: null,
  kind,
  encrypted: false,
  encryptedFile: null
})

describe('mobileRemoteFileIndex（F-21 远端房间附件扫描）', () => {
  beforeEach(() => {
    getRoomFilesMock.mockReset()
  })

  it('把房间文件条目映射为移动端类型并按时间倒序去重', () => {
    const files = mapRoomFileEntries([
      { roomId: '!a:hs', files: [entry('$1', 'file', 100, 'a.pdf'), entry('$2', 'image', 300, '')] },
      { roomId: '!b:hs', files: [entry('$2', 'image', 300, 'dup'), entry('$3', 'audio', 200, 'v.m4a')] }
    ])

    expect(files.map((f) => [f.id, f.type, f.roomId])).toEqual([
      ['$2', 'image', '!a:hs'],
      ['$3', 'audio', '!b:hs'],
      ['$1', 'document', '!a:hs']
    ])
    expect(files[0].name).toBe('$2')
  })

  it('逐会话扫描并对失败 / 不支持的房间降级跳过', async () => {
    getRoomFilesMock.mockImplementation(async (roomId: string) => {
      if (roomId === '!error:hs') throw new Error('boom')
      if (roomId === '!unsupported:hs') return { status: 'unsupported' as const }
      return { status: 'ok' as const, page: { files: [entry(`$${roomId}`, 'file', 10, 'doc')], nextToken: null } }
    })

    const files = await loadMobileRemoteFiles(['!a:hs', '!error:hs', '!unsupported:hs', '!a:hs'])

    expect(getRoomFilesMock).toHaveBeenCalledTimes(3)
    expect(files.map((f) => f.id)).toEqual(['$!a:hs'])
  })

  it('mergeMobileFiles 按 id 去重且取首个来源', () => {
    const merged = mergeMobileFiles(
      [{ id: '$1', name: 'remote', type: 'image', size: 1, time: 5, mxcUrl: 'mxc://r' }],
      [
        { id: '$1', name: 'local', type: 'image', size: 1, time: 5, mxcUrl: 'mxc://l' },
        { id: '$2', name: 'new', type: 'file', size: 2, time: 9, mxcUrl: 'mxc://n' }
      ]
    )

    expect(merged.map((f) => [f.id, f.name])).toEqual([
      ['$2', 'new'],
      ['$1', 'remote']
    ])
  })
})
