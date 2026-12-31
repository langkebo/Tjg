import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { MessageStatusEnum, MsgEnum } from '@/enums'
import { cancelActiveFileUploads, retryFileUploadTask } from '../fileUploadTaskRegistry'
import { useMsgInputFileUpload } from '../useMsgInputFileUpload'

const {
  showFeedbackMock,
  getStrategyMock,
  checkQuotaMock,
  uploadFileMock,
  uploadEncryptedFileMock,
  generateVideoThumbnailMock,
  generateVideoThumbnailWithMetadataMock,
  generateVideoThumbnailFromPathMock,
  encryptionState,
  getImageDimensionsMock,
  initQueueMock,
  updateFileStatusMock,
  updateFileProgressMock,
  updateFileServerProgressMock,
  queueState,
  requestAnimationFrameMock,
  cancelAnimationFrameMock
} = vi.hoisted(() => ({
  showFeedbackMock: vi.fn(),
  getStrategyMock: vi.fn(),
  checkQuotaMock: vi.fn(),
  uploadFileMock: vi
    .fn()
    .mockResolvedValue({ contentUri: 'mxc://example.com/blob', size: 100, mimetype: 'text/plain' }),
  uploadEncryptedFileMock: vi.fn(),
  generateVideoThumbnailMock: vi.fn(),
  generateVideoThumbnailWithMetadataMock: vi.fn(),
  generateVideoThumbnailFromPathMock: vi.fn(),
  encryptionState: { encrypted: false },
  getImageDimensionsMock: vi.fn(),
  initQueueMock: vi.fn((files: File[]) => {
    queueState.items = files.map((_, index) => ({ id: `file-${index + 1}` }))
  }),
  updateFileStatusMock: vi.fn(),
  updateFileProgressMock: vi.fn(),
  updateFileServerProgressMock: vi.fn(),
  queueState: {
    items: [] as Array<{ id: string }>
  },
  requestAnimationFrameMock: vi.fn((callback: FrameRequestCallback) => {
    callback(0)
    return 1
  }),
  cancelAnimationFrameMock: vi.fn()
}))

vi.mock('@/services/i18n', () => ({
  useI18nGlobal: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({
    showFeedback: showFeedbackMock
  })
}))

vi.mock('@/composables/common/useMitt', () => ({
  useMitt: {
    emit: vi.fn()
  }
}))

vi.mock('@/services/matrix/crypto/CryptoSDKAdapter', () => ({
  cryptoSDKAdapter: {
    requireRoomEncryptionState: vi.fn(async () => encryptionState.encrypted)
  }
}))

vi.mock('@/services/matrix/media/MatrixMediaService', () => ({
  matrixMediaService: {
    checkQuota: checkQuotaMock,
    uploadEncryptedFile: uploadEncryptedFileMock,
    uploadFile: uploadFileMock
  }
}))

vi.mock('@/strategy/MessageStrategy.ts', () => ({
  getStrategy: getStrategyMock
}))

vi.mock('../../common/useFileUploadQueue', () => ({
  globalFileUploadQueue: {
    initQueue: initQueueMock,
    updateFileStatus: updateFileStatusMock,
    updateFileProgress: updateFileProgressMock,
    updateFileServerProgress: updateFileServerProgressMock,
    queue: queueState
  }
}))

vi.mock('../../common/useUpload', () => ({
  UploadProviderEnum: { DEFAULT: 'default' },
  useUpload: () => ({
    uploadFile: vi.fn(),
    generateHashKey: vi.fn()
  })
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  readFile: vi.fn()
}))

vi.mock('@/utils/ImageUtils', () => ({
  getImageDimensions: getImageDimensionsMock
}))

vi.mock('@/utils/VideoThumbnail', () => ({
  generateVideoThumbnail: generateVideoThumbnailMock,
  generateVideoThumbnailWithMetadata: generateVideoThumbnailWithMetadataMock,
  generateVideoThumbnailFromPath: generateVideoThumbnailFromPathMock
}))

vi.mock('p-limit', () => ({
  default: () => (task: () => Promise<unknown>) => task()
}))

const createStrategy = () => ({
  msgType: MsgEnum.FILE,
  buildMessageType: vi.fn((id: string) => ({
    fromUser: { uid: '@me:example.com', username: 'Me', avatar: '' },
    message: {
      id,
      roomId: '',
      sendTime: Date.now(),
      status: MessageStatusEnum.PENDING,
      type: MsgEnum.FILE,
      body: {},
      messageMarks: {}
    },
    sendTime: Date.now(),
    loading: false
  })),
  buildMessageBody: vi.fn(() => ({})),
  getMsg: vi.fn(async () => ({
    type: MsgEnum.FILE,
    path: '/tmp/a.txt',
    fileName: 'a.txt',
    size: 100,
    mimeType: 'text/plain'
  })),
  uploadFile: vi.fn().mockResolvedValue({ uploadUrl: 'u', downloadUrl: 'd', config: {} }),
  doUpload: vi.fn().mockResolvedValue('mxc://example.com/a')
})

const createContext = () => ({
  reply: ref({ avatar: '', accountName: '', content: '', key: '', imgCount: 0 }),
  userUid: ref('@me:example.com'),
  globalStore: { currentSessionRoomId: '!room:example.com' },
  chatStore: {
    pushMsg: vi.fn().mockResolvedValue(undefined),
    updateMsg: vi.fn(),
    updateSessionLastActiveTime: vi.fn()
  },
  sendWithTracking: vi.fn().mockResolvedValue(undefined),
  getMessageContentType: vi.fn(() => MsgEnum.TEXT)
})

const createUploader = (ctx = createContext()) => {
  const messageInputDom = ref(document.createElement('div'))
  const uploader = useMsgInputFileUpload(messageInputDom, ctx, vi.fn())
  return { uploader, ctx }
}

const makeFile = (name: string, size: number) =>
  Object.defineProperty(new File(['x'], name, { type: 'text/plain' }), 'size', { value: size })

const makeImageFile = (name: string, size: number) =>
  Object.defineProperty(new File(['x'], name, { type: 'image/png' }), 'size', { value: size })

const makeVideoFile = (name: string, size: number) =>
  Object.defineProperty(new File(['x'], name, { type: 'video/mp4' }), 'size', { value: size })

const makeThumbnailFile = () =>
  Object.defineProperty(new File(['thumb'], 'thumbnail.jpg', { type: 'image/jpeg' }), 'size', { value: 321 })

describe('useMsgInputFileUpload 配额预检', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock)
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock)
    queueState.items = []
    getStrategyMock.mockResolvedValue(createStrategy())
    checkQuotaMock.mockResolvedValue({ limit: 1000, used: 100, remaining: 900 })
  })

  it('剩余空间不足时上传前提示且不创建队列', async () => {
    const { uploader } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 600), makeFile('b.txt', 500)])

    expect(showFeedbackMock).toHaveBeenCalledWith('setting.storage.quota_exceeded_upload', 'warning')
    expect(initQueueMock).not.toHaveBeenCalled()
    expect(getStrategyMock).not.toHaveBeenCalled()
  })

  it('剩余空间充足时正常进入上传流程', async () => {
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 100)])

    expect(showFeedbackMock).not.toHaveBeenCalledWith('setting.storage.quota_exceeded_upload', 'warning')
    expect(initQueueMock).toHaveBeenCalledTimes(1)
    // 一次由 sendFilesDirect 预插入占位消息，一次由 processGenericFile 追加任务消息
    expect(ctx.chatStore.pushMsg).toHaveBeenCalledTimes(2)
  })

  it('配额接口不可用（返回 null）时放行上传', async () => {
    checkQuotaMock.mockResolvedValue(null)
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 100)])

    expect(initQueueMock).toHaveBeenCalledTimes(1)
    expect(ctx.chatStore.pushMsg).toHaveBeenCalledTimes(2)
  })

  it('配额上限为 0 视为未启用配额，直接放行', async () => {
    checkQuotaMock.mockResolvedValue({ limit: 0, used: 0, remaining: 0 })
    const { uploader } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 100)])

    expect(initQueueMock).toHaveBeenCalledTimes(1)
  })
})

describe('useMsgInputFileUpload 无本地路径时走 blob 直传', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock)
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock)
    queueState.items = []
    getStrategyMock.mockResolvedValue(createStrategy())
    checkQuotaMock.mockResolvedValue(null)
    uploadFileMock.mockResolvedValue({ contentUri: 'mxc://example.com/blob', size: 100, mimetype: 'text/plain' })
  })

  it('File 没有 path 时用 matrixMediaService.uploadFile 直传，而不是 path 版上传', async () => {
    const strategy = createStrategy()
    // getMsg 返回的 path 为空 —— 这正是浏览器里 van-uploader 选出的 File 的形态
    strategy.getMsg.mockResolvedValue({
      type: MsgEnum.FILE,
      path: '',
      fileName: 'a.txt',
      size: 100,
      mimeType: 'text/plain'
    })
    getStrategyMock.mockResolvedValue(strategy)
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 100)])

    expect(uploadFileMock).toHaveBeenCalledTimes(1)
    expect(uploadFileMock.mock.calls[0][0]).toBeInstanceOf(File)
    // path 版上传链必须完全不被触碰（它读 Tauri 文件系统，浏览器里必抛）
    expect(strategy.uploadFile).not.toHaveBeenCalled()
    expect(strategy.doUpload).not.toHaveBeenCalled()
    // 上传完必须带 url 落库并真的发出去
    const updated = ctx.chatStore.updateMsg.mock.calls.at(-1)?.[0] as { body?: { url?: string } }
    expect(updated.body?.url).toBe('mxc://example.com/blob')
    expect(ctx.sendWithTracking).toHaveBeenCalled()
  })

  it('有本地路径时仍走 path 版上传（Tauri 拖拽/手输路径不回归）', async () => {
    const strategy = createStrategy()
    strategy.getMsg.mockResolvedValue({
      type: MsgEnum.FILE,
      path: '/tmp/a.txt',
      fileName: 'a.txt',
      size: 100,
      mimeType: 'text/plain'
    })
    getStrategyMock.mockResolvedValue(strategy)
    const { uploader } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 100)])

    expect(strategy.uploadFile).toHaveBeenCalledWith('/tmp/a.txt', expect.anything())
    expect(strategy.doUpload).toHaveBeenCalled()
    expect(uploadFileMock).not.toHaveBeenCalled()
  })
})

describe('useMsgInputFileUpload path 版上传失败时回退 blob', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock)
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock)
    queueState.items = []
    checkQuotaMock.mockResolvedValue(null)
    uploadFileMock.mockResolvedValue({ contentUri: 'mxc://example.com/blob', size: 100, mimetype: 'text/plain' })
  })

  it('path 版上传抛错（沙箱/Tauri shim 里 fs 不可用）时必须改走 blob 并照常发出', async () => {
    const strategy = createStrategy()
    strategy.getMsg.mockResolvedValue({
      type: MsgEnum.FILE,
      path: 'temp-file-1-a.txt',
      fileName: 'a.txt',
      size: 100,
      mimeType: 'text/plain'
    })
    // 模拟 Tauri fs 不可用：path 版上传抛 isFile 之类的 TypeError
    strategy.uploadFile.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'isFile')"))
    getStrategyMock.mockResolvedValue(strategy)
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 100)])

    expect(strategy.uploadFile).toHaveBeenCalled()
    expect(uploadFileMock).toHaveBeenCalledTimes(1)
    const updated = ctx.chatStore.updateMsg.mock.calls.at(-1)?.[0] as { body?: { url?: string } }
    expect(updated.body?.url).toBe('mxc://example.com/blob')
    expect(ctx.sendWithTracking).toHaveBeenCalled()
    // 回退成功不应把消息标成失败
    expect(ctx.chatStore.updateMsg).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }))
  })
})

describe('useMsgInputFileUpload 前置校验与进度回写', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock)
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock)
    queueState.items = []
    getStrategyMock.mockResolvedValue(createStrategy())
    checkQuotaMock.mockResolvedValue(null)
    uploadFileMock.mockResolvedValue({ contentUri: 'mxc://example.com/blob', size: 100, mimetype: 'text/plain' })
  })

  it('空文件直接拒绝并提示，不触发上传', async () => {
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeFile('empty.txt', 0)])

    expect(showFeedbackMock).toHaveBeenCalledWith('hooks.msg_input.file_send_failed:{"fileName":"empty.txt"}', 'error')
    expect(uploadFileMock).not.toHaveBeenCalled()
    expect(ctx.chatStore.updateMsg).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }))
    expect(ctx.sendWithTracking).not.toHaveBeenCalled()
  })

  it('path 版上传把进度回调写回全局队列', async () => {
    const strategy = createStrategy()
    strategy.doUpload.mockImplementation(
      async (_path: string, _url: string, options: { progressCallback?: (pct: number) => void }) => {
        options.progressCallback?.(50)
        return 'mxc://example.com/a'
      }
    )
    getStrategyMock.mockResolvedValue(strategy)
    const { uploader } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 100)])

    expect(updateFileProgressMock).toHaveBeenCalledWith('file-1', 50)
  })

  it('path 版分片上传把服务端分片进度写回全局队列', async () => {
    const strategy = createStrategy()
    strategy.doUpload.mockImplementation(
      async (
        _path: string,
        _url: string,
        options: {
          serverProgressCallback?: (progress: {
            uploadedChunks: number
            totalChunks: number
            uploadedSize: number
            totalSize: number
            status: string
          }) => void
        }
      ) => {
        options.serverProgressCallback?.({
          uploadedChunks: 2,
          totalChunks: 23,
          uploadedSize: 1024,
          totalSize: 11776,
          status: 'uploading'
        })
        return 'mxc://example.com/a'
      }
    )
    getStrategyMock.mockResolvedValue(strategy)
    const { uploader } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 100)])

    expect(updateFileServerProgressMock).toHaveBeenCalledWith('file-1', 2, 23, {
      uploadedSize: 1024,
      totalSize: 11776,
      status: 'uploading'
    })
  })
})

describe('useMsgInputFileUpload 图片走 m.image', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock)
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock)
    queueState.items = []
    checkQuotaMock.mockResolvedValue(null)
    uploadFileMock.mockResolvedValue({ contentUri: 'mxc://example.com/photo', size: 2048, mimetype: 'image/png' })
    getImageDimensionsMock.mockResolvedValue({ width: 640, height: 480 })
  })

  it('图片附件以 IMAGE 发送，并补齐 info 的宽高与 mimetype', async () => {
    const strategy = createStrategy()
    strategy.getMsg.mockResolvedValue({
      type: MsgEnum.FILE,
      path: '',
      fileName: 'photo.png',
      size: 2048,
      mimeType: 'image/png'
    })
    strategy.buildMessageBody.mockReturnValue({
      url: '',
      fileName: 'photo.png',
      size: 2048,
      mimeType: 'image/png'
    })
    getStrategyMock.mockResolvedValue(strategy)
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeImageFile('photo.png', 2048)])

    const payload = ctx.sendWithTracking.mock.calls.at(-1)?.[0]?.payload as {
      msgType: MsgEnum
      body: Record<string, unknown>
    }
    expect(payload.msgType).toBe(MsgEnum.IMAGE)
    expect(payload.body).toMatchObject({
      url: 'mxc://example.com/photo',
      fileName: 'photo.png',
      mimetype: 'image/png',
      width: 640,
      height: 480
    })
    // 本地气泡也要切成图片类型，不能在发送成功后还显示成文件卡片
    expect(ctx.chatStore.updateMsg).toHaveBeenCalledWith(
      expect.objectContaining({ msgId: expect.any(String), type: MsgEnum.IMAGE })
    )
  })

  it('尺寸读取失败时仍按 IMAGE 发送，宽高回退 0x0', async () => {
    getImageDimensionsMock.mockRejectedValue(new Error('decode failed'))
    const strategy = createStrategy()
    strategy.getMsg.mockResolvedValue({
      type: MsgEnum.FILE,
      path: '',
      fileName: 'photo.png',
      size: 2048,
      mimeType: 'image/png'
    })
    strategy.buildMessageBody.mockReturnValue({
      url: '',
      fileName: 'photo.png',
      size: 2048,
      mimeType: 'image/png'
    })
    getStrategyMock.mockResolvedValue(strategy)
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeImageFile('photo.png', 2048)])

    const payload = ctx.sendWithTracking.mock.calls.at(-1)?.[0]?.payload as {
      msgType: MsgEnum
      body: Record<string, unknown>
    }
    expect(payload.msgType).toBe(MsgEnum.IMAGE)
    expect(payload.body).toMatchObject({ width: 0, height: 0, mimetype: 'image/png' })
  })

  it('非图片附件仍以 FILE 发送', async () => {
    const strategy = createStrategy()
    strategy.buildMessageBody.mockReturnValue({
      url: '',
      fileName: 'a.txt',
      size: 100,
      mimeType: 'text/plain'
    })
    getStrategyMock.mockResolvedValue(strategy)
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeFile('a.txt', 100)])

    const payload = ctx.sendWithTracking.mock.calls.at(-1)?.[0]?.payload as {
      msgType: MsgEnum
      body: Record<string, unknown>
    }
    expect(payload.msgType).toBe(MsgEnum.FILE)
    expect(getImageDimensionsMock).not.toHaveBeenCalled()
  })
})

describe('useMsgInputFileUpload 视频走 m.video (D-20)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    encryptionState.encrypted = false
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock)
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock)
    queueState.items = []
    checkQuotaMock.mockResolvedValue(null)
    const thumbnailResult = () => ({ thumbnail: makeThumbnailFile(), durationMs: 2000 })
    generateVideoThumbnailMock.mockResolvedValue(makeThumbnailFile())
    generateVideoThumbnailWithMetadataMock.mockResolvedValue(thumbnailResult())
    generateVideoThumbnailFromPathMock.mockResolvedValue(thumbnailResult())
    uploadFileMock.mockImplementation(async (file: File) => ({
      contentUri: file.type.startsWith('image/') ? 'mxc://example.com/thumb' : 'mxc://example.com/video',
      size: file.size,
      mimetype: file.type
    }))
    uploadEncryptedFileMock.mockImplementation(async (file: File) => ({
      contentUri: file.type.startsWith('image/') ? 'mxc://example.com/enc-thumb' : 'mxc://example.com/enc-video',
      size: file.size,
      mimetype: file.type,
      encryptedFile: { v: 'v2', url: `mxc://example.com/${file.type.startsWith('image/') ? 'enc-thumb' : 'enc-video'}` }
    }))
  })

  const createVideoStrategy = () => {
    const strategy = createStrategy()
    strategy.getMsg.mockResolvedValue({
      type: MsgEnum.FILE,
      path: '',
      fileName: 'clip.mp4',
      size: 4096,
      mimeType: 'video/mp4'
    })
    strategy.buildMessageBody.mockReturnValue({
      url: '',
      fileName: 'clip.mp4',
      size: 4096,
      mimeType: 'video/mp4'
    })
    getStrategyMock.mockResolvedValue(strategy)
    return strategy
  }

  it('视频附件以 VIDEO 发送，并补齐 size/duration/缩略图字段', async () => {
    createVideoStrategy()
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeVideoFile('clip.mp4', 4096)])

    const payload = ctx.sendWithTracking.mock.calls.at(-1)?.[0]?.payload as {
      msgType: MsgEnum
      body: Record<string, unknown>
    }
    expect(payload.msgType).toBe(MsgEnum.VIDEO)
    expect(payload.body).toMatchObject({
      url: 'mxc://example.com/video',
      fileName: 'clip.mp4',
      mimetype: 'video/mp4',
      size: 4096,
      duration: 2000,
      thumbWidth: 300,
      thumbHeight: 150,
      thumbSize: 321,
      thumbUrl: 'mxc://example.com/thumb'
    })
    expect(uploadFileMock).toHaveBeenCalledTimes(2)
    expect(ctx.chatStore.updateMsg).toHaveBeenCalledWith(
      expect.objectContaining({ msgId: expect.any(String), type: MsgEnum.VIDEO })
    )
  })

  it('缩略图生成失败时仍按 VIDEO 发送，仅缺省缩略图字段', async () => {
    createVideoStrategy()
    generateVideoThumbnailMock.mockRejectedValue(new Error('decode failed'))
    generateVideoThumbnailWithMetadataMock.mockRejectedValue(new Error('decode failed'))
    generateVideoThumbnailFromPathMock.mockRejectedValue(new Error('decode failed'))
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeVideoFile('clip.mp4', 4096)])

    const payload = ctx.sendWithTracking.mock.calls.at(-1)?.[0]?.payload as {
      msgType: MsgEnum
      body: Record<string, unknown>
    }
    expect(payload.msgType).toBe(MsgEnum.VIDEO)
    expect(payload.body).toMatchObject({
      url: 'mxc://example.com/video',
      duration: 0,
      thumbSize: 0,
      thumbUrl: ''
    })
    expect(uploadFileMock).toHaveBeenCalledTimes(1)
  })

  it('加密房间中视频与缩略图都走加密上传，并写入 thumbnailEncryptedFile', async () => {
    createVideoStrategy()
    encryptionState.encrypted = true
    const { uploader, ctx } = createUploader()

    await uploader.sendFilesDirect([makeVideoFile('clip.mp4', 4096)])

    const payload = ctx.sendWithTracking.mock.calls.at(-1)?.[0]?.payload as {
      msgType: MsgEnum
      body: Record<string, unknown>
    }
    expect(payload.msgType).toBe(MsgEnum.VIDEO)
    expect(uploadEncryptedFileMock).toHaveBeenCalledTimes(2)
    expect(uploadFileMock).not.toHaveBeenCalled()
    expect(payload.body).toMatchObject({
      url: 'mxc://example.com/enc-video',
      fileName: 'clip.mp4',
      mimetype: 'video/mp4',
      size: 4096,
      thumbSize: 321,
      thumbnailEncryptedFile: { v: 'v2', url: 'mxc://example.com/enc-thumb' }
    })
    expect(payload.body.encryptedFile).toMatchObject({ v: 'v2', url: 'mxc://example.com/enc-video' })
    expect(payload.body.thumbUrl).toBeUndefined()
  })

  it('路径型视频仍生成缩略图与时长，并上传缩略图（桌面发送文件）', async () => {
    const strategy = createVideoStrategy()
    const { uploader, ctx } = createUploader()
    const pathFile = {
      kind: 'path' as const,
      path: '/Users/test/clip.mp4',
      name: 'clip.mp4',
      size: 4096,
      type: 'video/mp4'
    }

    await uploader.processGenericPathFile(pathFile, 'temp-path-video', strategy, '!room:example.com', ctx)

    expect(generateVideoThumbnailFromPathMock).toHaveBeenCalledWith('/Users/test/clip.mp4')
    expect(generateVideoThumbnailWithMetadataMock).not.toHaveBeenCalled()
    expect(uploadFileMock).toHaveBeenCalledTimes(1)
    expect(uploadFileMock).toHaveBeenCalledWith(expect.objectContaining({ name: 'thumbnail.jpg' }))
    const payload = ctx.sendWithTracking.mock.calls.at(-1)?.[0]?.payload as {
      msgType: MsgEnum
      body: Record<string, unknown>
    }
    expect(payload.msgType).toBe(MsgEnum.VIDEO)
    expect(payload.body).toMatchObject({
      duration: 2000,
      thumbWidth: 300,
      thumbHeight: 150,
      thumbSize: 321,
      thumbUrl: 'mxc://example.com/thumb'
    })
  })

  it('路径型加密视频的缩略图也走加密上传并写入 thumbnailEncryptedFile', async () => {
    const strategy = createVideoStrategy()
    encryptionState.encrypted = true
    const { uploader, ctx } = createUploader()
    const pathFile = {
      kind: 'path' as const,
      path: '/Users/test/clip.mp4',
      name: 'clip.mp4',
      size: 4096,
      type: 'video/mp4'
    }

    await uploader.processGenericPathFile(pathFile, 'temp-path-enc-video', strategy, '!room:example.com', ctx)

    expect(uploadEncryptedFileMock).toHaveBeenCalledTimes(2)
    expect(uploadFileMock).not.toHaveBeenCalled()
    const payload = ctx.sendWithTracking.mock.calls.at(-1)?.[0]?.payload as {
      msgType: MsgEnum
      body: Record<string, unknown>
    }
    expect(payload.msgType).toBe(MsgEnum.VIDEO)
    expect(payload.body).toMatchObject({
      duration: 2000,
      thumbSize: 321,
      thumbnailEncryptedFile: { v: 'v2', url: 'mxc://example.com/enc-thumb' }
    })
    expect(payload.body.thumbUrl).toBeUndefined()
  })
})

describe('useMsgInputFileUpload 取消与重试', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    encryptionState.encrypted = false
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock)
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock)
    queueState.items = []
    checkQuotaMock.mockResolvedValue(null)
  })

  it('取消上传会中止信号、标记失败，并可经重试重新上传', async () => {
    const strategy = createStrategy()
    strategy.getMsg.mockResolvedValue({
      type: MsgEnum.FILE,
      path: '',
      fileName: 'a.txt',
      size: 100,
      mimeType: 'text/plain'
    })
    getStrategyMock.mockResolvedValue(strategy)

    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    uploadFileMock.mockImplementationOnce(async (_file, _onProgress, _onServer, signal: AbortSignal) => {
      await firstGate
      if (signal.aborted) {
        const error = new Error('Upload aborted')
        error.name = 'AbortError'
        throw error
      }
      return { contentUri: 'mxc://example.com/first', size: 100, mimetype: 'text/plain' }
    })
    uploadFileMock.mockResolvedValueOnce({ contentUri: 'mxc://example.com/retry', size: 100, mimetype: 'text/plain' })

    const { uploader, ctx } = createUploader()
    const sending = uploader.sendFilesDirect([makeFile('a.txt', 100)])

    await vi.waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1))
    const firstCall = ctx.chatStore.pushMsg.mock.calls[0]
    if (!firstCall) throw new Error('pushMsg 未被调用')
    const tempMsgId = (firstCall[0] as { message: { id: string } }).message.id
    expect(cancelActiveFileUploads()).toBe(1)
    releaseFirst?.()
    await sending

    expect(ctx.chatStore.updateMsg).toHaveBeenCalledWith({
      msgId: tempMsgId,
      status: MessageStatusEnum.FAILED
    })
    expect(showFeedbackMock).toHaveBeenCalledWith('hooks.msg_input.file_upload_cancelled', 'info')
    expect(ctx.sendWithTracking).not.toHaveBeenCalled()

    expect(retryFileUploadTask(tempMsgId)).toBe(true)
    await vi.waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(ctx.sendWithTracking).toHaveBeenCalledTimes(1))
    const payload = ctx.sendWithTracking.mock.calls[0]?.[0]?.payload as { body: { url?: string } }
    expect(payload.body.url).toBe('mxc://example.com/retry')
  })
})
