import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getTags = vi.hoisted(() => vi.fn())
const setTag = vi.hoisted(() => vi.fn())
const removeTag = vi.hoisted(() => vi.fn())
vi.mock('@/services/matrix/room/RoomOperations', () => ({
  roomOperations: { getTags, setTag, removeTag }
}))
vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import { SESSION_ARCHIVE_TAG, useChatArchiveStore } from '../archive'

describe('useChatArchiveStore · 会话归档', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    getTags.mockReset()
    setTag.mockReset()
    removeTag.mockReset()
  })

  it('ensureLoaded 从 m.tag 读取各房间归档标记', async () => {
    getTags.mockImplementation(async (roomId: string) => {
      if (roomId === '!archived:test') return { [SESSION_ARCHIVE_TAG]: {} }
      return { work: {} }
    })
    const store = useChatArchiveStore()

    await store.ensureLoaded(['!archived:test', '!normal:test'])

    expect(store.isArchived('!archived:test')).toBe(true)
    expect(store.isArchived('!normal:test')).toBe(false)
  })

  it('setArchived(true) 写入 m.tag 并更新本地缓存', async () => {
    setTag.mockResolvedValueOnce(undefined)
    const store = useChatArchiveStore()

    const ok = await store.setArchived('!room:test', true)

    expect(ok).toBe(true)
    expect(setTag).toHaveBeenCalledWith('!room:test', SESSION_ARCHIVE_TAG)
    expect(store.isArchived('!room:test')).toBe(true)
  })

  it('setArchived(false) 删除 m.tag 并恢复为非归档', async () => {
    getTags.mockResolvedValueOnce({ [SESSION_ARCHIVE_TAG]: {} })
    removeTag.mockResolvedValueOnce(undefined)
    const store = useChatArchiveStore()
    await store.ensureLoaded(['!room:test'])

    const ok = await store.setArchived('!room:test', false)

    expect(ok).toBe(true)
    expect(removeTag).toHaveBeenCalledWith('!room:test', SESSION_ARCHIVE_TAG)
    expect(store.isArchived('!room:test')).toBe(false)
  })
})
