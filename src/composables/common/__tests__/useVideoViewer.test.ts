import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MsgEnum } from '@/enums'
import { useVideoViewer } from '../useVideoViewer'

const {
  getByLabelMock,
  createWebviewWindowMock,
  sendWindowPayloadMock,
  emitMock,
  showMock,
  setFocusMock,
  resetVideoListMock,
  patchMock,
  safeExistsPathMock,
  existsMock
} = vi.hoisted(() => ({
  getByLabelMock: vi.fn(),
  createWebviewWindowMock: vi.fn(),
  sendWindowPayloadMock: vi.fn(),
  emitMock: vi.fn(),
  showMock: vi.fn(),
  setFocusMock: vi.fn(),
  resetVideoListMock: vi.fn(),
  patchMock: vi.fn(),
  safeExistsPathMock: vi.fn(),
  existsMock: vi.fn()
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: {
    getByLabel: getByLabelMock
  }
}))

vi.mock('@tauri-apps/api/path', () => ({
  join: vi.fn(async (...parts: string[]) => parts.join('/'))
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: existsMock
}))

vi.mock('@/composables/common/useWindow', () => ({
  useWindow: () => ({
    createWebviewWindow: createWebviewWindowMock,
    sendWindowPayload: sendWindowPayloadMock
  })
}))

vi.mock('@/services/i18n', () => ({
  useI18nGlobal: () => ({ t: (key: string) => key })
}))

const messageMap: Record<string, unknown> = {}

vi.mock('@/stores/domains/chat/chat', () => ({
  useChatStore: () => ({
    currentMessageMap: messageMap
  })
}))

vi.mock('@/stores/domains/user/user', () => ({
  useUserStore: () => ({
    getUserRoomDir: vi.fn().mockResolvedValue('videos')
  })
}))

vi.mock('@/stores/domains/widget/videoViewer', () => ({
  useVideoViewer: () => ({
    videoList: [],
    currentVideoIndex: 0,
    resetVideoListOptimized: resetVideoListMock,
    $patch: patchMock
  })
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))

vi.mock('@/utils/PathUtil', () => ({
  getDownloadBaseDir: () => '/download',
  getDownloadBaseDirPath: vi.fn().mockResolvedValue('/download'),
  safeExistsPath: safeExistsPathMock
}))

const ENCRYPTED_FILE = {
  url: 'mxc://server/cipher',
  v: 'v2',
  key: { kty: 'oct', k: 'secret' },
  iv: 'iv',
  hashes: { sha256: 'hash' }
}

describe('useVideoViewer 独立窗口载荷', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    for (const key of Object.keys(messageMap)) {
      delete messageMap[key]
    }
    getByLabelMock.mockResolvedValue(null)
    safeExistsPathMock.mockResolvedValue(true)
    existsMock.mockResolvedValue(false)
  })

  it('新窗口打开前写入载荷，并使用加密视频持久化的本地路径', async () => {
    messageMap.encrypted = {
      message: {
        type: MsgEnum.VIDEO,
        body: {
          fileName: 'secret.mp4',
          localPath: '/data/encrypted/secret.mp4',
          encryptedFile: ENCRYPTED_FILE
        }
      }
    }

    await useVideoViewer().openVideoViewer(ENCRYPTED_FILE.url)

    expect(sendWindowPayloadMock).toHaveBeenCalledWith('videoViewer', {
      list: ['/data/encrypted/secret.mp4'],
      index: 0,
      currentVideoPath: '/data/encrypted/secret.mp4'
    })
    expect(sendWindowPayloadMock.mock.invocationCallOrder[0]).toBeLessThan(
      createWebviewWindowMock.mock.invocationCallOrder[0]
    )
    expect(resetVideoListMock).toHaveBeenCalledWith(['/data/encrypted/secret.mp4'], 0)
    expect(createWebviewWindowMock).toHaveBeenCalledWith(
      'common.window_titles.video_viewer',
      'videoViewer',
      800,
      600,
      '',
      true,
      800,
      600
    )
  })

  it('已有窗口时刷新载荷缓存并发送更新事件', async () => {
    messageMap.plain = {
      message: {
        type: MsgEnum.VIDEO,
        body: {
          url: 'mxc://server/video.mp4',
          localPath: '/data/video.mp4'
        }
      }
    }
    getByLabelMock.mockResolvedValue({
      emit: emitMock,
      show: showMock,
      setFocus: setFocusMock
    })

    await useVideoViewer().openVideoViewer('mxc://server/video.mp4')

    const payload = {
      list: ['/data/video.mp4'],
      index: 0,
      currentVideoPath: '/data/video.mp4'
    }
    expect(sendWindowPayloadMock).toHaveBeenCalledWith('videoViewer', payload)
    expect(emitMock).toHaveBeenCalledWith('video-updated', payload)
    expect(createWebviewWindowMock).not.toHaveBeenCalled()
  })
})
