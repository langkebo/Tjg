import { describe, expect, it, vi } from 'vitest'
import { installAndroidBackBridge } from '../androidBackBridge'

type BridgeWindow = Window & { __TJG_ANDROID_BACK__?: () => boolean }

const makeRouter = (path: string) =>
  ({
    currentRoute: { value: { path } },
    back: vi.fn(),
    replace: vi.fn()
  }) as unknown as Parameters<typeof installAndroidBackBridge>[0]

describe('installAndroidBackBridge（F-20 系统返回键逐级返回）', () => {
  it('根 Tab 页返回 false，交给原生退到后台', () => {
    const router = makeRouter('/mobile/message')
    const dispose = installAndroidBackBridge(router)

    expect((window as BridgeWindow).__TJG_ANDROID_BACK__?.()).toBe(false)
    expect(router.back).not.toHaveBeenCalled()
    dispose()
  })

  it('详情页且存在应用内历史时路由回退并返回 true', () => {
    const router = makeRouter('/mobile/chat-room/!room:hs')
    window.history.replaceState({ back: '/mobile/message' }, '')
    const dispose = installAndroidBackBridge(router)

    expect((window as BridgeWindow).__TJG_ANDROID_BACK__?.()).toBe(true)
    expect(router.back).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('深链直达详情页无应用内历史时回退到消息首页', () => {
    const router = makeRouter('/mobile/chat-room/!room:hs')
    window.history.replaceState(null, '')
    const dispose = installAndroidBackBridge(router)

    expect((window as BridgeWindow).__TJG_ANDROID_BACK__?.()).toBe(true)
    expect(router.replace).toHaveBeenCalledWith('/mobile/message')
    dispose()
  })

  it('存在遮罩弹层时优先点击遮罩关闭并返回 true', () => {
    const router = makeRouter('/mobile/message')
    const overlay = document.createElement('div')
    overlay.className = 'van-overlay'
    const clickSpy = vi.fn()
    overlay.addEventListener('click', clickSpy)
    document.body.appendChild(overlay)
    const dispose = installAndroidBackBridge(router)

    expect((window as BridgeWindow).__TJG_ANDROID_BACK__?.()).toBe(true)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    dispose()
    overlay.remove()
  })

  it('销毁后移除全局桥接函数', () => {
    const router = makeRouter('/mobile/message')
    const dispose = installAndroidBackBridge(router)
    dispose()

    expect((window as BridgeWindow).__TJG_ANDROID_BACK__).toBeUndefined()
  })
})
