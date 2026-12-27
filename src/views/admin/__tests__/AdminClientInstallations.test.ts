import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  makeClientInstallation,
  makeClientInstallationList
} from '@/services/matrix/admin/__tests__/fixtures/clientInstallations'
import type { ClientInstallation } from '@/services/matrix/admin/AdminClientInstallationsService'
import AdminClientInstallations from '../AdminClientInstallations.vue'

const { showFeedbackMock, composable, state } = vi.hoisted(() => ({
  showFeedbackMock: vi.fn(),
  composable: {
    loadInstallations: vi.fn().mockResolvedValue(true),
    revokeInstallation: vi.fn().mockResolvedValue(true)
  },
  state: {} as {
    installations?: import('vue').Ref<ClientInstallation[]>
    totalCount?: import('vue').Ref<number>
    loading?: import('vue').Ref<boolean>
    revokingId?: import('vue').Ref<string | null>
    error?: import('vue').Ref<string | null>
  }
}))

vi.mock('@/composables/admin', async () => {
  const { ref } = await import('vue')
  const installations = ref<ClientInstallation[]>(makeClientInstallationList().client_installations)
  const totalCount = ref(1)
  const loading = ref(false)
  const revokingId = ref<string | null>(null)
  const error = ref<string | null>(null)
  state.installations = installations
  state.totalCount = totalCount
  state.loading = loading
  state.revokingId = revokingId
  state.error = error
  return {
    useAdminClientInstallations: () => ({
      installations,
      totalCount,
      loading,
      revokingId,
      error,
      ...composable
    })
  }
})

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({ showFeedback: showFeedbackMock })
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key })
}))

vi.mock('@/components/admin/AdminTable.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name: 'AdminTable',
      props: ['columns', 'data', 'loading', 'pagination', 'rowKey', 'remote'],
      setup(props) {
        return () =>
          h('div', {
            'data-test': 'AdminTable',
            'data-count': String((props.data as unknown[] | undefined)?.length ?? 0)
          })
      }
    })
  }
})

vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')

  const passthrough = (name: string) =>
    defineComponent({
      name,
      props: ['title', 'subtitle', 'type', 'label', 'description', 'bordered', 'size'],
      setup(props, { slots }) {
        return () =>
          h('div', { 'data-test': name }, [
            props.title ? h('span', String(props.title)) : null,
            props.subtitle ? h('span', String(props.subtitle)) : null,
            slots.default?.(),
            slots.extra?.(),
            slots['header-extra']?.()
          ])
      }
    })

  return {
    NAlert: passthrough('NAlert'),
    NButton: defineComponent({
      name: 'NButton',
      props: ['loading', 'disabled', 'type'],
      emits: ['click'],
      setup(props, { slots, emit }) {
        return () =>
          h('button', { type: 'button', disabled: props.disabled, onClick: () => emit('click') }, slots.default?.())
      }
    }),
    NCard: passthrough('NCard'),
    NInput: defineComponent({
      name: 'NInput',
      props: { value: { type: String, default: '' }, placeholder: String, clearable: Boolean },
      emits: ['update:value'],
      setup(props, { emit }) {
        return () =>
          h('input', {
            value: props.value,
            onInput: (event: Event) => emit('update:value', (event.target as HTMLInputElement).value)
          })
      }
    }),
    NPageHeader: passthrough('NPageHeader'),
    NPopconfirm: defineComponent({
      name: 'NPopconfirm',
      emits: ['positive-click'],
      setup(_, { slots }) {
        return () => h('div', { 'data-test': 'NPopconfirm' }, [slots.trigger?.(), slots.default?.()])
      }
    }),
    NSpace: passthrough('NSpace'),
    NTag: defineComponent({
      name: 'NTag',
      props: ['type', 'size'],
      setup(_, { slots }) {
        return () => h('span', { 'data-test': 'NTag' }, slots.default?.())
      }
    })
  }
})

const mountPage = () => mount(AdminClientInstallations)

const findTable = (wrapper: ReturnType<typeof mountPage>) => wrapper.findComponent({ name: 'AdminTable' })

type ActionColumn = {
  key?: string
  render?: (row: ClientInstallation) => unknown
}

function findActionColumn(wrapper: ReturnType<typeof mountPage>): ActionColumn | undefined {
  const columns = findTable(wrapper).props('columns') as ActionColumn[]
  return columns.find((column) => column.key === 'actions')
}

describe('AdminClientInstallations', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    composable.loadInstallations.mockResolvedValue(true)
    composable.revokeInstallation.mockResolvedValue(true)
    state.installations!.value = makeClientInstallationList().client_installations
    state.totalCount!.value = 1
    state.loading!.value = false
    state.revokingId!.value = null
    state.error!.value = null
  })

  it('挂载时读取第一页安装实例', async () => {
    const wrapper = mountPage()
    await flushPromises()

    expect(composable.loadInstallations).toHaveBeenCalledWith({ offset: 0, limit: 50 })
    expect(findTable(wrapper).attributes('data-count')).toBe('1')
    expect(wrapper.text()).toContain('admin.clientInstallations.title')
  })

  it('按用户 ID 查询时重置到第一页并透传过滤条件', async () => {
    const wrapper = mountPage()
    await flushPromises()

    await wrapper.find('[data-testid="admin-client-installations-user-filter"]').setValue('@alice:example.org')
    await wrapper.find('[data-testid="admin-client-installations-search"]').trigger('click')
    await flushPromises()

    expect(composable.loadInstallations).toHaveBeenLastCalledWith({
      userId: '@alice:example.org',
      offset: 0,
      limit: 50
    })
  })

  it('查询失败时提示失败', async () => {
    const wrapper = mountPage()
    await flushPromises()
    composable.loadInstallations.mockResolvedValueOnce(false)

    await wrapper.find('[data-testid="admin-client-installations-search"]').trigger('click')
    await flushPromises()

    expect(showFeedbackMock).toHaveBeenCalledWith('admin.clientInstallations.loadFailed', 'error')
  })

  it('活跃实例操作列确认后吊销并提示结果', async () => {
    const wrapper = mountPage()
    await flushPromises()

    const actions = findActionColumn(wrapper)!
    const vnode = actions.render!(makeClientInstallation()) as { props?: { onPositiveClick?: () => Promise<void> } }
    expect(vnode.props?.onPositiveClick).toBeTypeOf('function')

    await vnode.props!.onPositiveClick!()
    await flushPromises()

    expect(composable.revokeInstallation).toHaveBeenCalledWith('inst-1')
    expect(showFeedbackMock).toHaveBeenCalledWith('admin.clientInstallations.revokeSuccess', 'success')
  })

  it('已吊销实例操作列不提供吊销按钮', async () => {
    const wrapper = mountPage()
    await flushPromises()

    const actions = findActionColumn(wrapper)!
    expect(actions.render!(makeClientInstallation({ status: 'revoked' }))).toBe('-')
  })

  it('吊销失败时提示失败', async () => {
    const wrapper = mountPage()
    await flushPromises()
    composable.revokeInstallation.mockResolvedValueOnce(false)

    const actions = findActionColumn(wrapper)!
    const vnode = actions.render!(makeClientInstallation()) as { props?: { onPositiveClick?: () => Promise<void> } }
    await vnode.props!.onPositiveClick!()
    await flushPromises()

    expect(showFeedbackMock).toHaveBeenCalledWith('admin.clientInstallations.revokeFailed', 'error')
  })
})
