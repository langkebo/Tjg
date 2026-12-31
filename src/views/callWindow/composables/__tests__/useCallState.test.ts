import { describe, expect, it, vi } from 'vitest'
import { CallTypeEnum } from '@/enums'

const { routeState } = vi.hoisted(() => ({
  routeState: {
    query: {} as Record<string, string>
  }
}))

vi.mock('vue-router', () => ({
  useRoute: () => routeState
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key })
}))

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: { getCurrent: () => ({ label: 'rtcCall' }) }
}))

vi.mock('@/stores/domains/chat/group', () => ({
  useGroupStore: () => ({ getUserInfo: () => undefined })
}))

vi.mock('@/utils/AvatarUtils', () => ({
  AvatarUtils: { getAvatarUrl: () => '' }
}))

import { parseCallRoute } from '../useCallState'

describe('parseCallRoute', () => {
  it('解析来电窗口 query 中的 callId 与 inviteEventId', () => {
    routeState.query = {
      remoteUserId: '@alice:example.com',
      roomId: '!room:example.com',
      callType: String(CallTypeEnum.VIDEO),
      isIncoming: 'true',
      callId: 'call-1',
      inviteEventId: '$invite-1'
    }

    const route = parseCallRoute()

    expect(route).toMatchObject({
      remoteUserId: '@alice:example.com',
      roomId: '!room:example.com',
      callType: CallTypeEnum.VIDEO,
      isReceiver: true,
      callId: 'call-1',
      inviteEventId: '$invite-1'
    })
  })

  it('去电窗口缺少通话透传字段时返回空字符串', () => {
    routeState.query = {
      remoteUserId: '@alice:example.com',
      roomId: '!room:example.com',
      callType: String(CallTypeEnum.AUDIO),
      isIncoming: 'false'
    }

    const route = parseCallRoute()

    expect(route.callId).toBe('')
    expect(route.inviteEventId).toBe('')
  })
})
