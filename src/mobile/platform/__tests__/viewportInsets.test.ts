import { describe, expect, it } from 'vitest'
import { applySafeAreaInsetVariables } from '../viewportInsets'

const readVars = (el: HTMLElement) => ({
  top: el.style.getPropertyValue('--safe-area-inset-top'),
  bottom: el.style.getPropertyValue('--safe-area-inset-bottom'),
  left: el.style.getPropertyValue('--safe-area-inset-left'),
  right: el.style.getPropertyValue('--safe-area-inset-right')
})

describe('applySafeAreaInsetVariables（D-44）', () => {
  it('把原生安全区值写入 CSS 变量供 max(env(), var()) 消费', () => {
    const el = document.createElement('html')
    applySafeAreaInsetVariables(el, { top: 66, bottom: 48, left: 0, right: 0 })
    expect(readVars(el)).toEqual({
      top: '66px',
      bottom: '48px',
      left: '0px',
      right: '0px'
    })
  })

  it('浮点值四舍五入，非法值按 0 处理并覆盖旧值', () => {
    const el = document.createElement('html')
    applySafeAreaInsetVariables(el, { top: 65.6, bottom: -8, left: Number.NaN, right: 12.2 })
    expect(readVars(el)).toEqual({
      top: '66px',
      bottom: '0px',
      left: '0px',
      right: '12px'
    })
  })
})
