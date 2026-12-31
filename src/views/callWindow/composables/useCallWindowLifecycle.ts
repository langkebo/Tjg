import { type WatchSource, type WatchStopHandle, watch } from 'vue'

interface OutgoingCallStartDeps {
  checkPermissions: () => Promise<{ audio: boolean }>
  checkAvailability: () => Promise<unknown>
  startCall: (roomId: string, options: { audio: boolean; video: boolean }) => Promise<boolean>
  closeWindow: () => Promise<void>
  logger?: { warn: (message: string, ...args: unknown[]) => void }
}

/**
 * 去电窗口挂载后启动通话：权限缺失或发起失败时关闭窗口，避免停留在空“准备中”界面。
 */
export async function startOutgoingCallOnMounted(
  roomId: string,
  video: boolean,
  deps: OutgoingCallStartDeps
): Promise<boolean> {
  const hasPerms = await deps.checkPermissions()
  if (!hasPerms.audio) {
    deps.logger?.warn('Missing audio permission, cannot start the call')
    await deps.closeWindow()
    return false
  }

  await deps.checkAvailability()
  const started = await deps.startCall(roomId, { audio: true, video })
  if (!started) {
    await deps.closeWindow()
    return false
  }
  return true
}

/** 远端挂断或通话出错后自动关闭独立通话窗口。 */
export function watchCallWindowTermination(
  state: WatchSource<string | null>,
  closeWindow: () => void | Promise<void>
): WatchStopHandle {
  return watch(state, (next) => {
    if (next === 'ended' || next === 'error') {
      void Promise.resolve(closeWindow()).catch(() => {})
    }
  })
}
