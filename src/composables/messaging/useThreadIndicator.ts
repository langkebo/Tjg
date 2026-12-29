import {
  computed,
  getCurrentInstance,
  type MaybeRefOrGetter,
  onBeforeUnmount,
  onMounted,
  ref,
  toValue,
  watch
} from 'vue'
import { matrixThreadService } from '@/services/matrix/messaging/MatrixThreadService'
import { matrixRoomRealtimeService } from '@/services/matrix/room/RealtimeService'

/**
 * 线程指示器共享逻辑（桌面 / 移动共用）。
 *
 * 两端只保留各自的 UI 差异（Naive UI / Vant），回复数读取与空态派生收敛在这里，
 * 避免同名组件的业务逻辑各自漂移。
 */
export function useThreadIndicator(roomId: MaybeRefOrGetter<string>, eventId: MaybeRefOrGetter<string>) {
  const replyCount = ref(0)

  const hasReplies = computed(() => replyCount.value > 0)

  let loadSeq = 0

  const loadThreadInfo = async () => {
    const currentRoomId = toValue(roomId)
    const currentEventId = toValue(eventId)
    const thread = matrixThreadService.getThread(currentRoomId, currentEventId)
    const localCount = thread?.replyCount ?? 0
    replyCount.value = localCount
    const seq = ++loadSeq
    try {
      // 以 v3 线程详情派生的统计为准，避免本地 SDK Thread 混入根消息/临时回显导致与线程面板计数不一致
      const stats = await matrixThreadService.getThreadStatsViaApi(currentRoomId, currentEventId)
      if (seq !== loadSeq) return
      if (stats) {
        replyCount.value = stats.totalReplies
      }
    } catch {
      // 统计接口不可用时保留本地计数
    }
  }

  let unsubscribe: (() => void) | undefined

  if (getCurrentInstance()) {
    onMounted(() => {
      loadThreadInfo()
      // 虚拟列表会复用消息行组件；props 切换后必须重新读取回复数，否则旧计数会残留到其它消息上。
      watch([() => toValue(roomId), () => toValue(eventId)], () => {
        replyCount.value = 0
        void loadThreadInfo()
      })
      // R-13：已有回复后入口文案需实时切换，不能只依赖 onMounted 首次快照。
      unsubscribe = matrixRoomRealtimeService.onThreadTimelineEvent(({ roomId: eventRoomId, event }) => {
        if (eventRoomId !== toValue(roomId)) return
        const relatesTo = (event.getContent() as { 'm.relates_to'?: { event_id?: string } } | null)?.['m.relates_to']
        const rootId = (event as { threadRootId?: string }).threadRootId ?? relatesTo?.event_id
        if (rootId !== toValue(eventId)) return
        loadThreadInfo()
      })
    })
    onBeforeUnmount(() => {
      unsubscribe?.()
      unsubscribe = undefined
    })
  }

  return { replyCount, hasReplies, loadThreadInfo }
}
