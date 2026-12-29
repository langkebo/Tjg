import { ref } from 'vue'
import { useMitt } from '@/composables/common/useMitt'
import { MittEnum } from '@/enums'

/** 会话列表右键是否展开 */
export const msgBoxShow = ref(false)
/** 窗口收缩状态 */
export const shrinkStatus = ref(false)

// 模块级别注册事件监听，避免 hook 被多次调用时重复注册
let isShrinkListenerRegistered = false
export const registerShrinkListener = () => {
  if (isShrinkListenerRegistered) return
  isShrinkListenerRegistered = true
  useMitt.on(MittEnum.SHRINK_WINDOW, async (event: unknown) => {
    shrinkStatus.value = event as boolean
  })
}
