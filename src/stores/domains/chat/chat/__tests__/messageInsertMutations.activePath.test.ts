import { afterEach, describe, expect, it } from 'vitest'
import { resolveActiveChatPath, resolveActiveChatRoomId } from '../messageActiveChatRoute'

describe('resolveActiveChatPath', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/')
  })

  it('优先采用有效的聊天路由路径', () => {
    expect(resolveActiveChatPath('/message/!room:server')).toBe('/message/!room:server')
    expect(resolveActiveChatPath('/mobile/chatRoom')).toBe('/mobile/chatRoom')
  })

  it('store 注入的路由失效时回退到当前 URL pathname', () => {
    window.history.replaceState({}, '', '/message/!room:server')
    expect(resolveActiveChatPath(undefined)).toBe('/message/!room:server')
    expect(resolveActiveChatPath('/')).toBe('/message/!room:server')
  })

  it('非聊天页保持原路由路径', () => {
    expect(resolveActiveChatPath('/contacts')).toBe('/contacts')
  })
})

describe('resolveActiveChatRoomId', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/')
  })

  it('从桌面与移动端聊天路径解析房间 ID', () => {
    expect(resolveActiveChatRoomId('/message/!room%3Aserver')).toBe('!room:server')
    expect(resolveActiveChatRoomId('/mobile/chatRoom/chatMain/!room:server')).toBe('!room:server')
  })

  it('路由注入失效或为空时回退到 URL pathname 解析', () => {
    window.history.replaceState({}, '', '/message/!room:server')
    expect(resolveActiveChatRoomId(undefined)).toBe('!room:server')
  })
})
