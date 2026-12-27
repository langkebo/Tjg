import { describe, expect, it } from 'vitest'
import { computeKeyboardInset, resolveKeyboardInset } from '../useViewportInset'

describe('computeKeyboardInset', () => {
  it('键盘收起时为 0', () => {
    expect(computeKeyboardInset(800, 800, 0)).toBe(0)
  })

  it('键盘弹出时返回被遮挡高度', () => {
    expect(computeKeyboardInset(800, 500, 0)).toBe(300)
  })

  it('visualViewport 有 offsetTop 时扣除偏移', () => {
    expect(computeKeyboardInset(800, 500, 50)).toBe(250)
  })

  it('取整且不为负', () => {
    expect(computeKeyboardInset(800, 499.4, 0)).toBe(301)
    expect(computeKeyboardInset(800, 900, 0)).toBe(0)
  })
})

describe('resolveKeyboardInset（D-44：WebView 91 visualViewport 不收缩时用原生 IME 兜底）', () => {
  it('visualViewport 正常收缩时仍以 visualViewport 为准', () => {
    expect(resolveKeyboardInset(800, 500, 0, 0)).toBe(300)
  })

  it('visualViewport 不收缩时回退到原生 IME 高度', () => {
    expect(resolveKeyboardInset(851, 851, 0, 300)).toBe(300)
  })

  it('两者取较大值，避免原生与 visualViewport 各报一半', () => {
    expect(resolveKeyboardInset(851, 851, 0, 180)).toBe(180)
    expect(resolveKeyboardInset(800, 550, 0, 200)).toBe(250)
  })

  it('原生值非法或为负时按 0 处理', () => {
    expect(resolveKeyboardInset(851, 851, 0, Number.NaN)).toBe(0)
    expect(resolveKeyboardInset(851, 851, 0, -12)).toBe(0)
    expect(resolveKeyboardInset(851, 851, 0, 299.6)).toBe(300)
  })
})
