import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import vClickable from '@/directives/v-clickable'
import { createI18nMock } from '~/tests/i18n-messages'
import HeaderBar from '../HeaderBar.vue'

const { routerPushMock } = vi.hoisted(() => ({ routerPushMock: vi.fn() }))

vi.mock('vue-i18n', () => createI18nMock())
vi.mock('@/router', () => ({
  default: { back: vi.fn(), push: routerPushMock, currentRoute: { value: { params: {} } } }
}))

const mountBar = (props: Record<string, unknown> = {}) =>
  mount(HeaderBar, {
    props: { roomName: '测试会话', ...props },
    global: { directives: { clickable: vClickable } }
  })

describe('HeaderBar 无障碍与路由上下文', () => {
  it('返回按钮与会话标题按钮带可读 aria-label 与键盘可达语义（J-11）', () => {
    const wrapper = mountBar()

    const buttons = wrapper.findAll('.header-bar [role="button"]')
    expect(buttons.map((item) => item.attributes('aria-label'))).toEqual(['返回', '聊天信息'])
    for (const button of buttons) {
      expect(button.attributes('tabindex')).toBe('0')
    }
  })

  it('进入聊天设置时把 roomId 带入路由查询参数（F-24）', async () => {
    routerPushMock.mockClear()
    const wrapper = mountBar({ roomId: '!room:matrix.test' })

    await wrapper.find('.header-bar__actions button:last-child').trigger('click')

    expect(routerPushMock).toHaveBeenCalledWith({
      name: 'mobileChatSetting',
      query: { roomId: '!room:matrix.test' }
    })
  })
})
