import { afterEach, describe, expect, it } from 'vitest'
import { ref } from 'vue'
import { RoomTypeEnum } from '@/enums'
import type { SessionItem } from '@/stores/domains/chat/chat'
import {
  countUndecryptableSessions,
  KEY_RECOVERY_GUIDE_DISMISS_PREFIX,
  useKeyRecoveryGuide
} from '../useKeyRecoveryGuide'

type SessionLike = SessionItem & { lastMsg?: string }

const makeSession = (text?: string, lastMsg?: string): SessionLike => ({
  roomId: '!test:matrix.test',
  name: '测试会话',
  type: RoomTypeEnum.SINGLE,
  unreadCount: 0,
  activeTime: 0,
  text,
  ...(lastMsg === undefined ? {} : { lastMsg })
})

const MARKER = '[无法解密的消息]'

describe('useKeyRecoveryGuide', () => {
  afterEach(() => {
    localStorage.clear()
  })

  it('countUndecryptableSessions 只统计预览命中标记的会话', () => {
    const sessions = [
      makeSession(`${MARKER} 来自 testuser2`),
      makeSession('普通消息'),
      makeSession(undefined),
      makeSession(`${MARKER}`)
    ]
    expect(countUndecryptableSessions(sessions, MARKER)).toBe(2)
  })

  it('移动端会话列表的 lastMsg 预览命中标记时也计入（真实 UI 来源）', () => {
    const sessions = [makeSession(undefined, `testuser2:${MARKER}`)]
    expect(countUndecryptableSessions(sessions, MARKER)).toBe(1)
  })

  it('所有会话都可解密时不显示引导', () => {
    const sessions = ref<SessionItem[]>([makeSession('你好'), makeSession('在吗')])
    const guide = useKeyRecoveryGuide({ sessions, marker: MARKER })
    expect(guide.visible.value).toBe(false)
    expect(guide.undecryptableCount.value).toBe(0)
  })

  it('存在无法解密预览时显示引导，并随会话恢复而消失', () => {
    const sessions = ref<SessionItem[]>([makeSession(MARKER)])
    const guide = useKeyRecoveryGuide({ sessions, marker: MARKER })
    expect(guide.visible.value).toBe(true)
    expect(guide.undecryptableCount.value).toBe(1)

    sessions.value = [makeSession('已恢复的明文')]
    expect(guide.visible.value).toBe(false)
  })

  it('关闭后按账号持久化，重新创建仍保持关闭', () => {
    const sessions = ref<SessionItem[]>([makeSession(MARKER)])
    const first = useKeyRecoveryGuide({ sessions, marker: MARKER, scope: '@testuser1:matrix.test' })
    expect(first.visible.value).toBe(true)

    first.dismiss()
    expect(first.visible.value).toBe(false)
    expect(localStorage.getItem(`${KEY_RECOVERY_GUIDE_DISMISS_PREFIX}.@testuser1:matrix.test`)).toBe('1')

    const second = useKeyRecoveryGuide({ sessions, marker: MARKER, scope: '@testuser1:matrix.test' })
    expect(second.visible.value).toBe(false)

    // 其他账号互不影响
    const other = useKeyRecoveryGuide({ sessions, marker: MARKER, scope: '@testuser2:matrix.test' })
    expect(other.visible.value).toBe(true)
  })
})
