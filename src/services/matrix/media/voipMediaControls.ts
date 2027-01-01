import type { MatrixClient } from '@/services/matrix/sdk'
import { createLogger } from '@/utils/Logger'
import { getCallById } from './voipHelpers'

const logger = createLogger('MatrixVoIP')

export interface CallMediaFlags {
  audioMuted: boolean
  videoMuted: boolean
  screensharing: boolean
}

const DEFAULT_FLAGS: CallMediaFlags = { audioMuted: false, videoMuted: false, screensharing: false }

/** 切换麦克风静音（经 SDK setMicrophoneMuted 作用于真实发送轨道）；通话不存在返回 null。 */
export async function toggleCallMute(
  client: MatrixClient,
  callId: string,
  states: Map<string, CallMediaFlags>
): Promise<boolean | null> {
  const call = getCallById(callId, client)
  if (!call) return null
  const state = states.get(callId) ?? { ...DEFAULT_FLAGS }
  const next = !state.audioMuted
  await call.setMicrophoneMuted(next)
  state.audioMuted = next
  states.set(callId, state)
  logger.info(`[VoIP] ${next ? '静音' : '取消静音'}: ${callId}`)
  return next
}

/** 切换本地视频（经 SDK setLocalVideoMuted 作用于真实发送轨道）；通话不存在返回 null。 */
export async function toggleCallVideo(
  client: MatrixClient,
  callId: string,
  states: Map<string, CallMediaFlags>
): Promise<boolean | null> {
  const call = getCallById(callId, client)
  if (!call) return null
  const state = states.get(callId) ?? { ...DEFAULT_FLAGS }
  const next = !state.videoMuted
  await call.setLocalVideoMuted(next)
  state.videoMuted = next
  states.set(callId, state)
  logger.info(`[VoIP] ${next ? '开启视频' : '关闭视频'}: ${callId}`)
  return next
}

/** 切换 1:1 屏幕共享（SDK setScreensharingEnabled）；通话不存在返回 null。 */
export async function toggleCallScreenshare(
  client: MatrixClient,
  callId: string,
  states: Map<string, CallMediaFlags>
): Promise<boolean | null> {
  const call = getCallById(callId, client)
  if (!call) return null
  const state = states.get(callId) ?? { ...DEFAULT_FLAGS }
  state.screensharing = Boolean(await call.setScreensharingEnabled(!state.screensharing, { audio: false }))
  states.set(callId, state)
  return state.screensharing
}
