import { computed, type MaybeRefOrGetter, type Ref, ref, toValue } from 'vue'

/** 会话列表「密钥恢复引导」横幅的关闭状态持久化键前缀（按当前账号隔离）。 */
export const KEY_RECOVERY_GUIDE_DISMISS_PREFIX = 'tjg.mobile.keyRecoveryGuide.dismissed'

/**
 * 可判定「无法解密」的会话预览形状。
 * - `lastMsg`：移动端会话列表由消息派生的展示预览（含发送者前缀），是真实 UI 显示来源
 * - `text`：store 层 SessionItem 自带的最新消息文本
 */
export interface UndecryptableSessionPreview {
  text?: string | undefined
  lastMsg?: string | undefined
}

/**
 * 统计会话列表预览文本命中「无法解密」标记的会话数。
 * marker 由调用方传入（通常是 i18n 的 `room_preview.media.decrypt_failed`），避免硬编码文案。
 */
export function countUndecryptableSessions(sessions: readonly UndecryptableSessionPreview[], marker: string): number {
  if (!marker) return 0
  let count = 0
  for (const session of sessions) {
    const previews = [session.lastMsg, session.text]
    if (previews.some((text) => typeof text === 'string' && text.includes(marker))) count += 1
  }
  return count
}

function dismissStorageKey(scope: string): string {
  return scope ? `${KEY_RECOVERY_GUIDE_DISMISS_PREFIX}.${scope}` : KEY_RECOVERY_GUIDE_DISMISS_PREFIX
}

function readDismissed(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function writeDismissed(key: string): void {
  try {
    localStorage.setItem(key, '1')
  } catch {
    // localStorage 不可用时仅本次会话关闭，不影响后续恢复
  }
}

/**
 * QA-004：新设备/清数据后登录时，若会话列表存在无法解密的预览，
 * 给出「密钥备份恢复」引导横幅（可关闭，按账号记忆）。
 */
export function useKeyRecoveryGuide(options: {
  sessions: Readonly<Ref<readonly UndecryptableSessionPreview[]>>
  marker: MaybeRefOrGetter<string>
  scope?: string
}) {
  const storageKey = dismissStorageKey(options.scope ?? '')
  const dismissed = ref(readDismissed(storageKey))
  const undecryptableCount = computed(() => countUndecryptableSessions(options.sessions.value, toValue(options.marker)))
  const visible = computed(() => !dismissed.value && undecryptableCount.value > 0)

  const dismiss = () => {
    dismissed.value = true
    writeDismissed(storageKey)
  }

  return { visible, undecryptableCount, dismiss }
}
