import { onMounted, onUnmounted, type Ref, ref } from 'vue'
import { readNativeViewportInsets } from '#/platform/viewportInsets'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { isAndroid } from '@/utils/PlatformConstants'

/** 输入框聚焦时轮询原生 IME 高度的间隔（仅在 Android 且可编辑元素聚焦时发起 IPC） */
const NATIVE_IME_POLL_INTERVAL_MS = 200

export function computeKeyboardInset(layoutHeight: number, viewportHeight: number, offsetTop: number): number {
  return Math.max(0, Math.round(layoutHeight - viewportHeight - offsetTop))
}

/**
 * 合并 visualViewport 计算值与原生 IME 高度（D-44）。
 *
 * WebView 91 在 edge-to-edge 下 `visualViewport.height` 不随键盘收缩，此时用原生
 * `WindowInsets` 的 IME 高度兜底；两者取较大值避免各报一半。
 */
export function resolveKeyboardInset(
  layoutHeight: number,
  viewportHeight: number,
  offsetTop: number,
  nativeImeInset = 0
): number {
  const visualInset = computeKeyboardInset(layoutHeight, viewportHeight, offsetTop)
  const nativeInset =
    typeof nativeImeInset === 'number' && Number.isFinite(nativeImeInset) ? Math.max(0, Math.round(nativeImeInset)) : 0
  return Math.max(visualInset, nativeInset)
}

const isEditableElement = (element: Element | null): boolean => {
  if (!element) return false
  const tagName = element.tagName
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') return true
  return element instanceof HTMLElement && element.isContentEditable
}

/**
 * 键盘遮挡高度。Android 在 enableEdgeToEdge 下窗口不随 IME 缩放，
 * 旧 WebView 上 visualViewport 也不可靠时，回退到原生 IME 高度（D-44）；
 * iOS 由原生 set_keyboard_adjustment 缩放 WebView，此时 inset 自然为 0。
 */
export function useViewportInset(): { keyboardInset: Ref<number> } {
  const keyboardInset = ref(0)
  const nativeImeInset = ref(0)
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let nativeQueryInFlight = false
  let disposed = false

  const update = () => {
    const viewport = window.visualViewport
    const viewportHeight = viewport ? viewport.height : window.innerHeight
    const offsetTop = viewport ? viewport.offsetTop : 0
    keyboardInset.value = resolveKeyboardInset(window.innerHeight, viewportHeight, offsetTop, nativeImeInset.value)
  }

  const refreshNativeImeInset = async () => {
    if (nativeQueryInFlight) return
    nativeQueryInFlight = true
    try {
      const insets = await readNativeViewportInsets()
      if (disposed || !insets) return
      const rawIme = insets.ime
      const next = typeof rawIme === 'number' && Number.isFinite(rawIme) ? Math.max(0, Math.round(rawIme)) : 0
      if (next !== nativeImeInset.value) {
        nativeImeInset.value = next
        update()
      }
    } finally {
      nativeQueryInFlight = false
    }
  }

  const pollNativeIme = () => {
    if (isEditableElement(document.activeElement)) {
      void refreshNativeImeInset()
      return
    }
    if (nativeImeInset.value !== 0) {
      nativeImeInset.value = 0
      update()
    }
  }

  onMounted(() => {
    update()
    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)
    window.addEventListener('orientationchange', update)
    window.addEventListener('resize', update)

    if (isAndroid() && hasTauriRuntime()) {
      document.addEventListener('focusin', pollNativeIme)
      document.addEventListener('focusout', pollNativeIme)
      pollTimer = setInterval(pollNativeIme, NATIVE_IME_POLL_INTERVAL_MS)
    }
  })

  onUnmounted(() => {
    disposed = true
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    document.removeEventListener('focusin', pollNativeIme)
    document.removeEventListener('focusout', pollNativeIme)
    window.visualViewport?.removeEventListener('resize', update)
    window.visualViewport?.removeEventListener('scroll', update)
    window.removeEventListener('orientationchange', update)
    window.removeEventListener('resize', update)
  })

  return { keyboardInset }
}
