// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/path', () => ({
  appCacheDir: vi.fn().mockResolvedValue('/cache'),
  join: vi.fn().mockResolvedValue('/cache/file')
}))
vi.mock('@tauri-apps/plugin-fs', () => ({ writeFile: vi.fn() }))
vi.mock('@/utils/PathUtil', () => ({ getCacheBaseDir: () => 'cache' }))
vi.mock('@/utils/TauriInvokeHandler', () => ({ invokeWithResult: vi.fn() }))
vi.mock('@/utils/TempFileManager', () => ({ removeTempFile: vi.fn() }))
vi.mock('@/utils/PlatformConstants', () => ({ isDesktop: () => false }))
vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import { generateVideoThumbnailWithMetadata } from '../VideoThumbnail'

class FakeVideo {
  preload = ''
  muted = false
  playsInline = false
  src = ''
  duration = 2.5
  currentTime = 0
  videoWidth = 1280
  videoHeight = 720
  readyState = 0
  onloadedmetadata: (() => void) | null = null
  onloadeddata: (() => void) | null = null
  oncanplay: (() => void) | null = null
  onseeked: (() => void) | null = null
  onerror: (() => void) | null = null
  play = vi.fn().mockResolvedValue(undefined)
  pause = vi.fn()
  removeAttribute = vi.fn()
  load = vi.fn(() => {
    queueMicrotask(() => {
      this.readyState = 1
      this.onloadedmetadata?.()
      // 模拟 Android WebView：只触发首帧数据就绪，不触发 seeked
      this.readyState = 2
      this.onloadeddata?.()
    })
  })
}

class FakeImage {
  width = 300
  height = 150
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  set src(_value: string) {
    queueMicrotask(() => this.onload?.())
  }
}

describe('generateVideoThumbnailWithMetadata - local WebView fallback', () => {
  let fakeVideo: FakeVideo
  let canvases: Array<{ width: number; height: number; toBlob: ReturnType<typeof vi.fn> }>

  beforeEach(() => {
    fakeVideo = new FakeVideo()
    canvases = []
    vi.stubGlobal('Image', FakeImage)
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn().mockReturnValue('blob:mock'),
      revokeObjectURL: vi.fn()
    })
    const originalCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag === 'video') return fakeVideo as unknown as HTMLElement
      if (tag === 'canvas') {
        const canvas = {
          width: 0,
          height: 0,
          getContext: vi.fn().mockReturnValue({ drawImage: vi.fn() }),
          toBlob: vi.fn((callback: (blob: Blob | null) => void) => {
            callback(new Blob(['thumb'], { type: 'image/jpeg' }))
          })
        }
        canvases.push(canvas)
        return canvas as unknown as HTMLElement
      }
      return originalCreateElement(tag)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('Android WebView 不触发 seeked 时也能用 loadeddata 截取首帧', async () => {
    const file = new File(['video'], 'clip.mp4', { type: 'video/mp4' })

    const result = await generateVideoThumbnailWithMetadata(file)

    expect(result.thumbnail.name).toBe('thumbnail.jpg')
    expect(result.thumbnail.type).toBe('image/jpeg')
    expect(result.durationMs).toBe(2500)
    expect(fakeVideo.preload).toBe('auto')
    expect(fakeVideo.muted).toBe(true)
    expect(fakeVideo.playsInline).toBe(true)
    expect(fakeVideo.play).toHaveBeenCalled()
    // 截帧画布按 640 长边缩放，避免 4K 视频在移动端分配超大画布
    expect(canvases[0]?.width).toBe(640)
    expect(canvases[0]?.height).toBe(360)
  })
})
