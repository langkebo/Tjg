/** 桌面会话路由为 `/message/:roomId?`，移动端为 `/mobile/chatRoom`，不能只匹配裸 `/message` */
const isMessageChatRoute = (path?: string): boolean =>
  path === '/message' || Boolean(path?.startsWith('/message/')) || Boolean(path?.startsWith('/mobile/chatRoom'))

/**
 * 解析当前聊天路由路径。
 *
 * Pinia store 可能在组件 setup 之外首次实例化，此时 `useRoute()` 注入可能为空或停留在初始值，
 * 导致 store 内实时消息误判为「不在聊天页」。URL pathname 始终是路由的最终事实来源，
 * 因此当注入路由未命中时回退到 pathname。
 */
export const resolveActiveChatPath = (routePath?: string): string | undefined => {
  if (isMessageChatRoute(routePath)) {
    return routePath
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.location?.pathname === 'string' &&
    isMessageChatRoute(window.location.pathname)
  ) {
    return window.location.pathname
  }
  return routePath
}

/**
 * 从聊天路由路径解析当前打开的房间 ID。
 *
 * 桌面端路径为 `/message/:roomId`，移动端为 `/mobile/chatRoom/chatMain/:roomId`。
 * 路由直接恢复（如冷启动/刷新）时全局 store 的 currentSessionRoomId 可能尚未写入，
 * 以地址栏房间 ID 为准可避免把当前房间的新消息误判为未读。
 */
export const resolveActiveChatRoomId = (routePath?: string): string | undefined => {
  const path = resolveActiveChatPath(routePath)
  if (!path) {
    return undefined
  }
  const match = path.match(/^\/message\/([^/?#]+)/) ?? path.match(/^\/mobile\/chatRoom\/chatMain\/([^/?#]+)/)
  if (!match?.[1]) {
    return undefined
  }
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

/**
 * 汇总当前聊天路由状态：优先从地址栏解析目标房间，解析不到时回退到全局当前会话。
 * `hasChatRoute` 表示当前路由本身是否为聊天页（用于区分「停留在会话列表」）。
 */
export const resolveActiveChatRouteState = (
  routePath: string | undefined,
  fallbackRoomId: string | undefined
): { targetRoomId: string; hasChatRoute: boolean } => {
  const path = resolveActiveChatPath(routePath)
  return {
    targetRoomId: resolveActiveChatRoomId(path) || fallbackRoomId || '',
    hasChatRoute: isMessageChatRoute(path)
  }
}
