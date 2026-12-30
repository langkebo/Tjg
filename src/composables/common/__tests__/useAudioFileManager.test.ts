import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAudioFileManager } from '../useAudioFileManager'

const { readFileMock, existsMock, createObjectURLMock, revokeObjectURLMock } = vi.hoisted(() => ({
  readFileMock: vi.fn(),
  existsMock: vi.fn(),
  createObjectURLMock: vi.fn(() => 'blob:local-audio'),
  revokeObjectURLMock: vi.fn()
}))

vi.mock('@tauri-apps/api/path', () => ({
  join: vi.fn(async (...parts: string[]) => parts.join('/'))
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  create: vi.fn(),
  exists: existsMock,
  mkdir: vi.fn(),
  readFile: readFileMock
}))

vi.mock('@/utils/PathUtil', () => ({
  getCacheBaseDir: () => 'AppCache',
  getFilesMeta: vi.fn(),
  getImageCache: (folder: string, userId: string) => `cache/${userId}/${folder}/`
}))

vi.mock('@/utils/PlatformConstants', () => ({
  isMac: () => false
}))

vi.mock('@/utils/HttpClient', () => ({
  HttpClient: {
    get: vi.fn()
  }
}))

vi.mock('@tauri-apps/plugin-log', () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn()
}))

describe('useAudioFileManager 本地缓存语音播放', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: createObjectURLMock,
      revokeObjectURL: revokeObjectURLMock
    })
  })

  it('相对缓存路径不转成 asset://，而是读取本地文件生成 blob 播放地址', async () => {
    readFileMock.mockResolvedValue(new Uint8Array([1, 2, 3]))
    const manager = useAudioFileManager('@me:matrix.test')

    const url = await manager.getAudioUrl('cache/@me_matrix.test/audio/voice.mp3')

    expect(readFileMock).toHaveBeenCalledWith('cache/@me_matrix.test/audio/voice.mp3', {
      baseDir: 'AppCache'
    })
    expect(createObjectURLMock).toHaveBeenCalledTimes(1)
    expect(url).toBe('blob:local-audio')
    expect(url.startsWith('asset://')).toBe(false)
  })

  it('相对缓存路径读取波形时直接按缓存目录读字节，不调用远程元数据接口', async () => {
    readFileMock.mockResolvedValue(new Uint8Array([4, 5, 6]))
    const manager = useAudioFileManager('@me:matrix.test')

    const buffer = await manager.loadAudioWaveform('cache/@me_matrix.test/audio/voice.mp3')

    expect(readFileMock).toHaveBeenCalledWith('cache/@me_matrix.test/audio/voice.mp3', {
      baseDir: 'AppCache'
    })
    expect(new Uint8Array(buffer as ArrayBuffer)).toEqual(new Uint8Array([4, 5, 6]))
  })

  it('blob 播放地址原样返回，不再做文件探测', async () => {
    const manager = useAudioFileManager('@me:matrix.test')

    await expect(manager.getAudioUrl('blob:tjg-media')).resolves.toBe('blob:tjg-media')
    expect(readFileMock).not.toHaveBeenCalled()
  })
})
