import { flushPromises, mount, shallowMount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const {
  showMock,
  listenMock,
  getWindowPayloadMock,
  downloadFileMock,
  downloadEncryptedFileMock,
  readFileMock,
  writeFileMock,
  saveDialogMock,
  showFeedbackMock,
  hasAuthenticatedSessionMock,
  ensureClientReadyMock,
  waitForClientReadyMock,
  getClientMock
} = vi.hoisted(() => ({
  showMock: vi.fn().mockResolvedValue(undefined),
  listenMock: vi.fn().mockResolvedValue(() => {}),
  getWindowPayloadMock: vi.fn(),
  downloadFileMock: vi.fn(),
  downloadEncryptedFileMock: vi.fn(),
  readFileMock: vi.fn(),
  writeFileMock: vi.fn().mockResolvedValue(undefined),
  saveDialogMock: vi.fn(),
  showFeedbackMock: vi.fn(),
  hasAuthenticatedSessionMock: vi.fn(),
  ensureClientReadyMock: vi.fn(),
  waitForClientReadyMock: vi.fn(),
  getClientMock: vi.fn()
}))

vi.mock('@tauri-apps/api/webviewWindow', () => {
  const current = {
    label: 'imageViewer',
    show: (...args: unknown[]) => showMock(...args),
    listen: (...args: unknown[]) => listenMock(...args)
  }
  return {
    WebviewWindow: { getCurrent: () => current },
    getCurrentWebviewWindow: () => current
  }
})

vi.mock('@tauri-apps/plugin-fs', () => ({
  readFile: (...args: unknown[]) => readFileMock(...args),
  writeFile: (...args: unknown[]) => writeFileMock(...args)
}))

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: (...args: unknown[]) => saveDialogMock(...args)
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key })
}))

vi.mock('@/utils/AppHarness', () => ({
  hasTauriRuntime: () => true
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

vi.mock('@/composables/common/useTauriListener', () => ({
  useTauriListener: () => ({ addListener: vi.fn() })
}))

vi.mock('@/composables/common/usePlatformClose', () => ({
  usePlatformClose: () => ({ closeCurrentWindow: vi.fn().mockResolvedValue(undefined) })
}))

vi.mock('@/composables/common/useWindow', () => ({
  useWindow: () => ({ getWindowPayload: (...args: unknown[]) => getWindowPayloadMock(...args) })
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({ showFeedback: (...args: unknown[]) => showFeedbackMock(...args) })
}))

vi.mock('@/stores/domains/widget/fileDownload', () => ({
  useFileDownloadStore: () => ({
    downloadFile: (...args: unknown[]) => downloadFileMock(...args),
    downloadEncryptedFile: (...args: unknown[]) => downloadEncryptedFileMock(...args)
  })
}))

vi.mock('@/services/matrix/auth/SessionOrchestrator', () => ({
  sessionOrchestrator: {
    hasAuthenticatedSession: (...args: unknown[]) => hasAuthenticatedSessionMock(...args),
    ensureClientReady: (...args: unknown[]) => ensureClientReadyMock(...args)
  }
}))

vi.mock('@/services/matrix/MatrixClientService', () => {
  const service = {
    waitForClientReady: (...args: unknown[]) => waitForClientReadyMock(...args),
    getClient: (...args: unknown[]) => getClientMock(...args)
  }
  return { matrixClientService: service, default: service }
})

import { resetWindowSessionReadyForTest } from '@/composables/common/useWindowSessionReady'
import ImageViewerWindow from '../index.vue'

const IMAGE_URL = 'https://hs.example.com/_matrix/client/v1/media/download/matrix.top/media-id?allow_redirect=true'

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
  await nextTick()
  await flushPromises()
}

function mountView() {
  return shallowMount(ImageViewerWindow)
}

describe('imageViewerWindow 媒体加载', () => {
  const createObjectUrlMock = vi.fn(() => 'blob:viewer-image')
  const revokeObjectUrlMock = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    resetWindowSessionReadyForTest()
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectUrlMock, configurable: true })
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectUrlMock, configurable: true })
    getClientMock.mockReturnValue(null)
    hasAuthenticatedSessionMock.mockResolvedValue(true)
    waitForClientReadyMock.mockResolvedValue(undefined)
    readFileMock.mockResolvedValue(new Uint8Array([1, 2, 3]))
    downloadFileMock.mockResolvedValue('C:\\cache\\image.png')
    getWindowPayloadMock.mockResolvedValue({
      list: [IMAGE_URL],
      originalList: [IMAGE_URL],
      localPaths: [''],
      mimeTypes: ['image/png'],
      encryptedFiles: [null],
      fileNames: ['test.png'],
      index: 0
    })
  })

  it('waits for window session ready before downloading media', async () => {
    let resolveEnsure!: () => void
    ensureClientReadyMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveEnsure = () => {
            getClientMock.mockReturnValue({ tag: 'client' })
            resolve()
          }
        })
    )

    const wrapper = mountView()
    await settle()
    // 会话仍在恢复时不能发起媒体下载，否则会触发“客户端未初始化”
    expect(downloadFileMock).not.toHaveBeenCalled()

    resolveEnsure()
    await settle()

    expect(downloadFileMock).toHaveBeenCalledWith(IMAGE_URL, 'test.png')
    expect(wrapper.find('img').exists()).toBe(true)
    expect(wrapper.find('img').attributes('src')).toBe('blob:viewer-image')
    expect(wrapper.text()).not.toContain('message.image_viewer.load_failed')
  })

  it('saves the loaded local copy without requesting the remote url again', async () => {
    ensureClientReadyMock.mockImplementation(() => {
      getClientMock.mockReturnValue({ tag: 'client' })
      return Promise.resolve()
    })
    saveDialogMock.mockResolvedValue('C:\\Users\\test\\saved.png')

    const wrapper = mount(ImageViewerWindow, {
      global: { stubs: { ActionBar: true } }
    })
    await settle()

    await wrapper.find('button[aria-label="message.image_viewer.save_as"]').trigger('click')
    await settle()

    expect(readFileMock).toHaveBeenCalledWith('C:\\cache\\image.png')
    expect(writeFileMock).toHaveBeenCalledWith('C:/Users/test/saved.png', new Uint8Array([1, 2, 3]))
    expect(showFeedbackMock).toHaveBeenCalledWith('utils.file_download_success', 'success')
  })

  it('shows load failed without downloading when session is unavailable', async () => {
    hasAuthenticatedSessionMock.mockResolvedValue(false)

    const wrapper = mountView()
    await settle()

    expect(downloadFileMock).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('message.image_viewer.load_failed')
  })
})
