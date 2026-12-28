import { describe, expect, it, vi } from 'vitest'
import { handleMobileMenuForwardRequest, resolveMobileMenuForwardPayload } from '../mobileMenuForward'

const msg = (id: string, checked: boolean, roomId = '!room:hs') => ({
  isCheck: checked,
  message: { id, roomId }
})

describe('resolveMobileMenuForwardPayload（F-17 移动端长按菜单转发）', () => {
  it('单条勾选消息复用转发对话框载荷，eventIds 保持空数组', () => {
    expect(resolveMobileMenuForwardPayload([msg('$a', false), msg('$b', true)], '!fallback:hs')).toEqual({
      eventId: '$b',
      roomId: '!room:hs',
      eventIds: []
    })
  })

  it('多条勾选消息带上 eventIds', () => {
    expect(resolveMobileMenuForwardPayload([msg('$a', true), msg('$b', true)], '!fallback:hs')).toEqual({
      eventId: '$a',
      roomId: '!room:hs',
      eventIds: ['$a', '$b']
    })
  })

  it('消息缺少 roomId 时回落到当前会话房间号', () => {
    const payload = resolveMobileMenuForwardPayload([msg('$a', true, '')], '!fallback:hs')
    expect(payload?.roomId).toBe('!fallback:hs')
  })

  it('没有勾选消息或缺少房间号时返回 null', () => {
    expect(resolveMobileMenuForwardPayload([msg('$a', false)], '!fallback:hs')).toBeNull()
    expect(resolveMobileMenuForwardPayload([msg('$a', true, '')], '')).toBeNull()
    expect(resolveMobileMenuForwardPayload([], '!fallback:hs')).toBeNull()
  })

  it('handleMobileMenuForwardRequest 仅响应 open-forward 并退出多选态', () => {
    const store = {
      chatMessageList: [msg('$a', true)],
      setMsgMultiChoose: vi.fn(),
      clearMsgCheck: vi.fn()
    }

    expect(handleMobileMenuForwardRequest(store, { action: 'other' }, '!fallback:hs')).toBeNull()
    expect(store.setMsgMultiChoose).not.toHaveBeenCalled()

    expect(handleMobileMenuForwardRequest(store, { action: 'open-forward' }, '!fallback:hs')).toEqual({
      eventId: '$a',
      roomId: '!room:hs',
      eventIds: []
    })
    expect(store.setMsgMultiChoose).toHaveBeenCalledWith(false)
    expect(store.clearMsgCheck).toHaveBeenCalledTimes(1)
  })
})
