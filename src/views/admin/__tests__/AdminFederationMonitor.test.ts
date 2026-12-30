import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AdminFederationMonitor from '../AdminFederationMonitor.vue'

const { getDestinationsMock, getBlacklistMock, reconnectMock, showFeedbackMock } = vi.hoisted(() => ({
  getDestinationsMock: vi.fn(),
  getBlacklistMock: vi.fn(),
  reconnectMock: vi.fn(),
  showFeedbackMock: vi.fn()
}))

vi.mock('@/services/matrix/admin', () => ({
  adminService: {
    getFederationDestinations: getDestinationsMock,
    getFederationBlacklist: getBlacklistMock,
    reconnectFederation: reconnectMock
  }
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({
    showFeedback: showFeedbackMock
  })
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  })
}))

vi.mock('@/components/federation/FedStatusBadge.vue', () => ({
  default: {
    name: 'FedStatusBadge',
    props: ['status', 'size'],
    template: '<span data-test="FedStatusBadge">{{ status }}</span>'
  }
}))

vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')

  const passthrough = (name: string, tag = 'div') =>
    defineComponent({
      name,
      props: [
        'show',
        'title',
        'subtitle',
        'cols',
        'xGap',
        'yGap',
        'responsive',
        'itemResponsive',
        'span',
        'size',
        'label'
      ],
      setup(props, { slots }) {
        return () =>
          h(tag, { 'data-test': name }, [
            props.label ? h('span', { 'data-test': `${name}-label` }, String(props.label)) : null,
            slots.default?.(),
            slots.extra?.()
          ])
      }
    })

  return {
    NButton: defineComponent({
      name: 'NButton',
      props: ['loading', 'type', 'size'],
      emits: ['click'],
      setup(_, { slots, emit }) {
        return () => h('button', { type: 'button', onClick: () => emit('click') }, slots.default?.())
      }
    }),
    NCard: passthrough('NCard'),
    NDataTable: defineComponent({
      name: 'NDataTable',
      props: ['data', 'columns', 'loading', 'pagination', 'rowKey', 'striped'],
      setup(props) {
        return () => h('div', { 'data-test': 'NDataTable' }, JSON.stringify(props.data ?? []))
      }
    }),
    NGi: passthrough('NGi'),
    NGrid: passthrough('NGrid'),
    NInput: defineComponent({
      name: 'NInput',
      props: ['value', 'placeholder', 'clearable'],
      emits: ['update:value'],
      setup(props, { emit }) {
        return () =>
          h('input', {
            'data-test': 'NInput',
            value: props.value as string,
            onInput: (e: Event) => emit('update:value', (e.target as HTMLInputElement).value)
          })
      }
    }),
    NPageHeader: passthrough('NPageHeader'),
    NSpace: passthrough('NSpace'),
    NStatistic: passthrough('NStatistic')
  }
})

describe('AdminFederationMonitor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDestinationsMock.mockResolvedValue([
      {
        destination: 'matrix.org',
        status: 'active',
        failureCount: 0,
        lastSuccessfulTs: 1700000000000
      },
      {
        destination: 'example.com',
        status: 'rejected',
        failureCount: 2
      }
    ])
    getBlacklistMock.mockResolvedValue([{ domain: 'blocked.example.com' }])
    reconnectMock.mockResolvedValue(undefined)
  })

  const mountComponent = () => mount(AdminFederationMonitor)

  it('挂载时加载联邦目的地而非黑名单', async () => {
    mountComponent()
    await flushPromises()

    expect(getDestinationsMock).toHaveBeenCalledTimes(1)
    expect(getBlacklistMock).not.toHaveBeenCalled()
  })

  it('根据目的地状态与失败数计算状态统计', async () => {
    const wrapper = mountComponent()
    await flushPromises()

    // matrix.org → online，example.com → offline
    const stats = wrapper.findAll('[data-test="NStatistic"]')
    expect(stats[0].text()).toContain('2')
    expect(stats[1].text()).toContain('1')
    expect(stats[3].text()).toContain('1')
    const table = wrapper.findComponent({ name: 'NDataTable' })
    expect(table.text()).toContain('matrix.org')
    expect(table.text()).toContain('offline')
  })

  it('active 但有连续失败记录的目的地标记为 degraded', async () => {
    getDestinationsMock.mockResolvedValue([{ destination: 'flaky.example.com', status: 'active', failureCount: 3 }])
    const wrapper = mountComponent()
    await flushPromises()

    const table = wrapper.findComponent({ name: 'NDataTable' })
    expect(table.text()).toContain('degraded')
  })

  it('黑名单域名不出现在监控列表', async () => {
    const wrapper = mountComponent()
    await flushPromises()

    const table = wrapper.findComponent({ name: 'NDataTable' })
    expect(table.text()).not.toContain('blocked.example.com')
  })

  it('搜索框过滤服务器列表', async () => {
    const wrapper = mountComponent()
    await flushPromises()

    const searchInput = wrapper.find('input[data-test="NInput"]')
    await searchInput.setValue('matrix')
    await flushPromises()

    const table = wrapper.findComponent({ name: 'NDataTable' })
    expect(table.text()).toContain('matrix.org')
    expect(table.text()).not.toContain('example.com')
  })

  it('加载失败时记录日志但不崩溃', async () => {
    getDestinationsMock.mockRejectedValue(new Error('network down'))
    const wrapper = mountComponent()
    await flushPromises()

    // 页面仍然渲染；空列表时 AdminTable 不画表头，改为空态
    expect(wrapper.findComponent({ name: 'NDataTable' }).exists()).toBe(false)
    expect(wrapper.find('.empty-state').exists()).toBe(true)
  })
})
