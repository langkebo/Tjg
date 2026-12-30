import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useFileDownloadStore } from '../fileDownload'

const {
  downloadBytesMock,
  downloadFileBytesMock,
  downloadEncryptedBytesMock,
  downloadSignedBytesMock,
  existsMock,
  writeFileMock,
  showFeedbackMock
} = vi.hoisted(() => ({
  downloadBytesMock: vi.fn(),
  downloadFileBytesMock: vi.fn(),
  downloadEncryptedBytesMock: vi.fn(),
  downloadSignedBytesMock: vi.fn(),
  existsMock: vi.fn(),
  writeFileMock: vi.fn(),
  showFeedbackMock: vi.fn()
}))

vi.mock('@tauri-apps/api/path', () => ({
  join: async (...parts: string[]) => parts.filter(Boolean).join('/')
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: existsMock,
  writeFile: writeFileMock
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({ showFeedback: showFeedbackMock })
}))

vi.mock('@/stores/domains/user/user', () => ({
  useUserStore: () => ({
    userInfo: { uid: 'user-1' },
    getUserRoomDir: async () => 'chat-files',
    getUserRoomAbsoluteDir: async () => '/abs/chat-files'
  })
}))

vi.mock('@/stores/domains/chat/matrix', () => ({
  useMatrixStore: () => ({ userId: 'user-1' })
}))

vi.mock('@/utils/Md5Util', () => ({
  md5FromString: async () => 'hash'
}))

vi.mock('@/utils/HttpClient', () => ({
  HttpClient: { downloadBytes: downloadBytesMock }
}))

vi.mock('@/utils/PathUtil', () => ({
  getDownloadBaseDir: () => 'Base',
  getDownloadBaseDirPath: async () => '/abs',
  getFilesMeta: async () => [{ exists: false }],
  getUserEncryptedMediaDir: async (uid: string) => `userData/${uid}/encrypted-media`,
  sanitizeFileName: (value: string) =>
    value
      .replace(/^.*[\\/]/, '')
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/[. ]+$/g, '') || '_'
}))

vi.mock('@/services/matrix/media/MatrixMediaService', () => ({
  matrixMediaService: {
    downloadFileBytes: downloadFileBytesMock,
    downloadEncryptedFileBytes: downloadEncryptedBytesMock,
    downloadSignedFileBytes: downloadSignedBytesMock
  }
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  })
}))

const createDeferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('fileDownload store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
    existsMock.mockResolvedValue(false)
    writeFileMock.mockResolvedValue(undefined)
  })

  it('同一文件并发下载只发起一次请求和一次写入', async () => {
    const gate = createDeferred<ArrayBuffer>()
    downloadFileBytesMock.mockReturnValue(gate.promise)
    const store = useFileDownloadStore()

    const first = store.downloadFile('https://media.test/a.bin', 'a.bin')
    const second = store.downloadFile('https://media.test/a.bin', 'a.bin')

    gate.resolve(new ArrayBuffer(4))
    const [firstPath, secondPath] = await Promise.all([first, second])

    expect(downloadFileBytesMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(firstPath).toBe(secondPath)
    expect(firstPath).toBe('/abs/chat-files/a.bin')
  })

  it('下载结束后释放任务，后续请求可重新执行', async () => {
    downloadFileBytesMock.mockResolvedValue(new ArrayBuffer(4))
    const store = useFileDownloadStore()

    await store.downloadFile('https://media.test/b.bin', 'b.bin')
    await store.downloadFile('https://media.test/b.bin', 'b.bin')

    expect(downloadFileBytesMock).toHaveBeenCalledTimes(2)
  })

  it('同一加密文件并发下载只解密一次', async () => {
    const gate = createDeferred<Uint8Array>()
    downloadEncryptedBytesMock.mockReturnValue(gate.promise)
    const store = useFileDownloadStore()
    const encryptedFile = { url: 'mxc://server/enc', v: 'v2' }

    const first = store.downloadEncryptedFile('mxc://server/enc', 'enc.bin', encryptedFile)
    const second = store.downloadEncryptedFile('mxc://server/enc', 'enc.bin', encryptedFile)

    gate.resolve(new Uint8Array([1, 2, 3]))
    const [firstPath, secondPath] = await Promise.all([first, second])

    expect(downloadEncryptedBytesMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(firstPath).toBe(secondPath)
  })

  it('加密文件缓存模式写入按账号隔离的目录，命中缓存后不再解密', async () => {
    downloadEncryptedBytesMock.mockResolvedValue(new Uint8Array([1, 2, 3]))
    const store = useFileDownloadStore()
    const encryptedFile = { url: 'mxc://server/enc-cache', v: 'v2' }

    const firstPath = await store.downloadEncryptedFile('mxc://server/enc-cache', 'photo.png', encryptedFile, {
      cache: true
    })

    expect(writeFileMock).toHaveBeenCalledWith('userData/user-1/encrypted-media/hash.png', expect.anything(), {
      baseDir: 'Base'
    })
    expect(firstPath).toBe('/abs/userData/user-1/encrypted-media/hash.png')

    existsMock.mockResolvedValue(true)
    const secondPath = await store.downloadEncryptedFile('mxc://server/enc-cache', 'photo.png', encryptedFile, {
      cache: true
    })

    expect(downloadEncryptedBytesMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(secondPath).toBe(firstPath)
  })

  it('同一 URL 保存为不同文件名时互不干扰', async () => {
    downloadFileBytesMock.mockResolvedValue(new ArrayBuffer(4))
    const store = useFileDownloadStore()

    const [firstPath, secondPath] = await Promise.all([
      store.downloadFile('https://media.test/shared.bin', 'a.bin'),
      store.downloadFile('https://media.test/shared.bin', 'b.bin')
    ])

    expect(downloadFileBytesMock).toHaveBeenCalledTimes(2)
    expect(firstPath).toBe('/abs/chat-files/a.bin')
    expect(secondPath).toBe('/abs/chat-files/b.bin')
  })

  it('下载失败后释放任务，重试会重新发起请求', async () => {
    downloadFileBytesMock.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(new ArrayBuffer(4))
    const store = useFileDownloadStore()

    const failed = await store.downloadFile('https://media.test/c.bin', 'c.bin')
    const retried = await store.downloadFile('https://media.test/c.bin', 'c.bin')

    expect(failed).toBeNull()
    expect(retried).toBe('/abs/chat-files/c.bin')
    expect(downloadFileBytesMock).toHaveBeenCalledTimes(2)
  })

  it('mxc 非加密附件经媒体服务解析后下载，不再直接 fetch mxc', async () => {
    downloadFileBytesMock.mockResolvedValue(new Uint8Array([1, 2, 3]))
    const store = useFileDownloadStore()

    const path = await store.downloadFile('mxc://media.test/m1', 'm1.bin')

    expect(downloadFileBytesMock).toHaveBeenCalledWith('mxc://media.test/m1')
    expect(downloadBytesMock).not.toHaveBeenCalled()
    expect(path).toBe('/abs/chat-files/m1.bin')
    expect(store.getFileStatus('mxc://media.test/m1')).toMatchObject({ status: 'completed', progress: 100 })
  })

  it('签名媒体链接走后端 download_signed 通道，并完成进度状态', async () => {
    downloadSignedBytesMock.mockResolvedValue(new Uint8Array([1, 2, 3]))
    const store = useFileDownloadStore()
    const signedUrl =
      'https://hs.example.com/_matrix/media/v3/download_signed/hs.example.com/m1/s.bin?signature=sig&expires=1893456000'

    const path = await store.downloadFile(signedUrl, 's.bin')

    expect(downloadSignedBytesMock).toHaveBeenCalledWith({
      serverName: 'hs.example.com',
      mediaId: 'm1',
      filename: 's.bin',
      signature: 'sig',
      expires: 1893456000
    })
    expect(downloadBytesMock).not.toHaveBeenCalled()
    expect(path).toBe('/abs/chat-files/s.bin')
    expect(store.getFileStatus(signedUrl)).toMatchObject({ status: 'completed', progress: 100 })
  })

  it('服务端文件名含 Windows 非法字符时清洗后再落盘', async () => {
    downloadFileBytesMock.mockResolvedValue(new Uint8Array([1, 2, 3]))
    const store = useFileDownloadStore()

    const path = await store.downloadFile('mxc://media.test/bad-name', '报告:第1版?.txt')

    expect(path).toBe('/abs/chat-files/报告_第1版_.txt')
    expect(writeFileMock).toHaveBeenCalledWith('chat-files/报告_第1版_.txt', expect.anything(), {
      baseDir: 'Base'
    })
  })

  it('下载失败 toast 不直接暴露 M_UNKNOWN 502 原始错误', async () => {
    const transportError = Object.assign(new Error('M_UNKNOWN (HTTP 502 Bad Gateway)'), {
      errcode: 'M_UNKNOWN',
      httpStatus: 502
    })
    downloadFileBytesMock.mockRejectedValueOnce(transportError).mockResolvedValueOnce(new ArrayBuffer(4))
    const store = useFileDownloadStore()

    const failed = await store.downloadFile('https://media.test/e.bin', 'e.bin')

    expect(failed).toBeNull()
    expect(showFeedbackMock).toHaveBeenCalledWith('文件下载失败: 网关错误，请稍后重试', 'error')
    expect(store.getFileStatus('https://media.test/e.bin')).toMatchObject({
      status: 'failed',
      error: '网关错误，请稍后重试'
    })

    const retried = await store.downloadFile('https://media.test/e.bin', 'e.bin')
    expect(retried).toBe('/abs/chat-files/e.bin')
  })

  it('签名媒体下载失败时标记 failed 并允许重试', async () => {
    downloadSignedBytesMock
      .mockRejectedValueOnce(new Error('signed expired'))
      .mockResolvedValueOnce(new Uint8Array([1]))
    const store = useFileDownloadStore()
    const signedUrl =
      'https://hs.example.com/_matrix/media/v3/download_signed/hs.example.com/m1/d.bin?signature=sig&expires=1893456000'

    const failed = await store.downloadFile(signedUrl, 'd.bin')
    expect(failed).toBeNull()
    expect(store.getFileStatus(signedUrl)).toMatchObject({ status: 'failed', error: 'signed expired' })
    expect(showFeedbackMock).toHaveBeenCalled()

    const retried = await store.downloadFile(signedUrl, 'd.bin')
    expect(retried).toBe('/abs/chat-files/d.bin')
    expect(downloadSignedBytesMock).toHaveBeenCalledTimes(2)
  })
})
