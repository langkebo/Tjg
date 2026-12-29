/** 处理聊天区域点击事件，用于清除回复样式和气泡激活状态 */
export const clearReplyOnChatAreaClick = (event: Event, clearActiveReply: () => void): void => {
  const target = event.target as Element

  // 检查点击目标是否为回复相关元素
  const isReplyElement =
    target.closest('.reply-bubble') || target.matches('.active-reply') || target.closest('.active-reply')

  // 如果点击的不是回复相关元素，清除activeReply样式
  if (!isReplyElement) {
    clearActiveReply()
  }
}

type LiveFailureTranslateKey =
  | 'home.chat_main.live_update_failed_network'
  | 'home.chat_main.live_update_failed_permission'
  | 'home.chat_main.live_update_failed_server'
  | 'home.chat_main.live_update_failed'

/** 实时帧失败按归类给出可行动文案；无法归类时回落通用描述，不猜原因 */
export const resolveLiveFailureMessage = (
  category: string | undefined,
  t: (key: LiveFailureTranslateKey) => string
): string => {
  switch (category) {
    case 'network':
      return t('home.chat_main.live_update_failed_network')
    case 'permission':
      return t('home.chat_main.live_update_failed_permission')
    case 'server':
      return t('home.chat_main.live_update_failed_server')
    default:
      return t('home.chat_main.live_update_failed')
  }
}
