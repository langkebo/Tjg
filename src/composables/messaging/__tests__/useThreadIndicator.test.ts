import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'

const getThreadMock = vi.fn()
const getThreadStatsViaApiMock = vi.fn()
const onThreadTimelineEventMock = vi.fn()

vi.mock('@/services/matrix/messaging/MatrixThreadService', () => ({
  matrixThreadService: {
    getThread: (...args: unknown[]) => getThreadMock(...args),
    getThreadStatsViaApi: (...args: unknown[]) => getThreadStatsViaApiMock(...args)
  }
}))

vi.mock('@/services/matrix/room/RealtimeService', () => ({
  matrixRoomRealtimeService: {
    onThreadTimelineEvent: (...args: unknown[]) => onThreadTimelineEventMock(...args)
  }
}))

const { useThreadIndicator } = await import('@/composables/messaging/useThreadIndicator')

describe('useThreadIndicator', () => {
  beforeEach(() => {
    getThreadMock.mockReset()
    getThreadStatsViaApiMock.mockReset()
    getThreadStatsViaApiMock.mockResolvedValue(null)
    onThreadTimelineEventMock.mockReset()
  })

  it('P-03: 服务端线程统计可用时覆盖本地重复计数', async () => {
    getThreadMock.mockReturnValue({ replyCount: 2 })
    getThreadStatsViaApiMock.mockResolvedValue({ totalReplies: 1 })
    const { replyCount, loadThreadInfo } = useThreadIndicator(
      () => '!room:test',
      () => '$root:test'
    )

    await loadThreadInfo()

    expect(getThreadStatsViaApiMock).toHaveBeenCalledWith('!room:test', '$root:test')
    expect(replyCount.value).toBe(1)
  })

  it('读取线程回复数并派生 hasReplies', () => {
    getThreadMock.mockReturnValue({ replyCount: 3 })
    const { replyCount, hasReplies, loadThreadInfo } = useThreadIndicator(
      () => '!room:test',
      () => '$event:test'
    )

    loadThreadInfo()

    expect(getThreadMock).toHaveBeenCalledWith('!room:test', '$event:test')
    expect(replyCount.value).toBe(3)
    expect(hasReplies.value).toBe(true)
  })

  it('线程不存在时保持 0 且 hasReplies 为 false', () => {
    getThreadMock.mockReturnValue(null)
    const { replyCount, hasReplies, loadThreadInfo } = useThreadIndicator(
      () => '!room:test',
      () => '$event:test'
    )

    loadThreadInfo()

    expect(replyCount.value).toBe(0)
    expect(hasReplies.value).toBe(false)
  })

  it('响应式 roomId/eventId 变化后按最新值读取', () => {
    const roomId = ref('!a:test')
    const eventId = ref('$a:test')
    getThreadMock.mockReturnValue({ replyCount: 1 })
    const { loadThreadInfo } = useThreadIndicator(roomId, eventId)

    loadThreadInfo()
    expect(getThreadMock).toHaveBeenLastCalledWith('!a:test', '$a:test')

    roomId.value = '!b:test'
    eventId.value = '$b:test'
    loadThreadInfo()
    expect(getThreadMock).toHaveBeenLastCalledWith('!b:test', '$b:test')
  })

  it('虚拟列表复用消息行切换 eventId 后重新读取回复数（不残留上一条消息的计数）', async () => {
    const roomId = ref('!room:test')
    const eventId = ref('$thread-root:test')
    getThreadMock.mockImplementation((_room: string, id: string) =>
      id === '$thread-root:test' ? { replyCount: 1 } : null
    )

    const Host = defineComponent({
      setup() {
        const { replyCount } = useThreadIndicator(
          () => roomId.value,
          () => eventId.value
        )
        return () => h('div', String(replyCount.value))
      }
    })
    const wrapper = mount(Host)
    await nextTick()
    expect(wrapper.text()).toBe('1')

    eventId.value = '$other:test'
    await nextTick()
    await Promise.resolve()
    expect(getThreadMock).toHaveBeenLastCalledWith('!room:test', '$other:test')
    expect(wrapper.text()).toBe('0')

    eventId.value = '$thread-root:test'
    await nextTick()
    await Promise.resolve()
    expect(wrapper.text()).toBe('1')
    wrapper.unmount()
  })

  it('R-13: 线程新回复到达时实时刷新回复数并释放订阅', async () => {
    const unsubscribe = vi.fn()
    let emitThreadEvent: ((data: { roomId: string; event: unknown }) => void) | undefined
    onThreadTimelineEventMock.mockImplementation((callback: (data: { roomId: string; event: unknown }) => void) => {
      emitThreadEvent = callback
      return unsubscribe
    })
    getThreadMock.mockReturnValue({ replyCount: 0 })

    const Host = defineComponent({
      setup() {
        const { replyCount, hasReplies } = useThreadIndicator(
          () => '!room:test',
          () => '$root:test'
        )
        return () => h('div', `${replyCount.value}:${hasReplies.value}`)
      }
    })
    const wrapper = mount(Host)

    expect(getThreadMock).toHaveBeenCalledWith('!room:test', '$root:test')
    expect(wrapper.text()).toBe('0:false')

    getThreadMock.mockReturnValue({ replyCount: 1 })
    emitThreadEvent?.({
      roomId: '!room:test',
      event: {
        threadRootId: '$root:test',
        getContent: () => ({ 'm.relates_to': { rel_type: 'm.thread', event_id: '$root:test' } })
      }
    })
    await nextTick()
    expect(wrapper.text()).toBe('1:true')
    expect(getThreadMock).toHaveBeenLastCalledWith('!room:test', '$root:test')

    getThreadMock.mockClear()
    emitThreadEvent?.({ roomId: '!other:test', event: { getContent: () => ({}) } })
    expect(getThreadMock).not.toHaveBeenCalled()

    wrapper.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
