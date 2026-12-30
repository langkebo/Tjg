import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ActionBar from '@/components/windows/ActionBar.vue'
import { useAlwaysOnTopStore } from '@/stores/domains/settings/alwaysOnTop'

const mocks = vi.hoisted(() => ({
  windowMock: {
    label: 'home',
    setAlwaysOnTop: vi.fn().mockResolvedValue(undefined),
    isMaximized: vi.fn().mockResolvedValue(false),
    isFullscreen: vi.fn().mockResolvedValue(false),
    onResized: vi.fn().mockResolvedValue(() => {}),
    onCloseRequested: vi.fn(),
    hide: vi.fn(),
    minimize: vi.fn(),
    maximize: vi.fn(),
    unmaximize: vi.fn()
  }
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: {
    getCurrent: () => mocks.windowMock,
    getAll: vi.fn().mockResolvedValue([])
  }
}))
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn() }))
vi.mock('@tauri-apps/plugin-process', () => ({ exit: vi.fn() }))
vi.mock('@/router', () => ({ default: { push: vi.fn() } }))
vi.mock('@/composables/common/usePlatformClose', () => ({
  usePlatformClose: () => ({ closeCurrentWindow: vi.fn() })
}))
vi.mock('@/composables/common/useWindow', () => ({
  useWindow: () => ({ resizeWindow: vi.fn() })
}))
vi.mock('@/composables/common/useMitt', () => ({
  useMitt: { on: vi.fn(), off: vi.fn(), emit: vi.fn() }
}))
vi.mock('@/utils/AppHarness', () => ({ hasTauriRuntime: () => true }))
vi.mock('@/utils/PlatformConstants', () => ({
  isCompatibility: () => false,
  isMac: () => true,
  isWindows: () => false
}))

describe('ActionBar macOS 窗口置顶（ISS-30）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mocks.windowMock.label = 'home'
    mocks.windowMock.setAlwaysOnTop.mockClear()
  })

  it('macOS 未显式传 topWinLabel 时按当前窗口标签提供置顶按钮并可切换', async () => {
    const wrapper = mount(ActionBar, {
      props: { shrink: false },
      global: { directives: { clickable: {} } }
    })
    const pin = wrapper.find('[data-testid="action-bar-always-on-top"]')
    expect(pin.exists()).toBe(true)

    await pin.trigger('click')
    expect(mocks.windowMock.setAlwaysOnTop).toHaveBeenLastCalledWith(true)
    expect(useAlwaysOnTopStore().getWindowTop('home')).toBe(true)

    await pin.trigger('click')
    expect(mocks.windowMock.setAlwaysOnTop).toHaveBeenLastCalledWith(false)
    expect(useAlwaysOnTopStore().getWindowTop('home')).toBe(false)
  })

  it('不同窗口标签的置顶状态互相独立', async () => {
    mocks.windowMock.label = 'windowHome--2'
    const wrapper = mount(ActionBar, {
      props: { shrink: false },
      global: { directives: { clickable: {} } }
    })
    await wrapper.find('[data-testid="action-bar-always-on-top"]').trigger('click')

    const store = useAlwaysOnTopStore()
    expect(store.getWindowTop('windowHome--2')).toBe(true)
    expect(store.getWindowTop('home')).toBeUndefined()
  })
})
