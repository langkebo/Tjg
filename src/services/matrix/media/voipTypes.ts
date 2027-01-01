/**
 * VoIP 服务 — 类型定义模块。
 *
 * 从 MatrixVoIPService 抽离，包含通话、媒体流、参与者、统计等接口。
 */

import type { MatrixClient, CallEvent as SdkCallEvent } from '@/services/matrix/sdk'

export interface VoIPCall {
  callId: string
  roomId: string
  type: 'voice' | 'video'
  on(event: string, callback: (...args: unknown[]) => void): void
  off(event: string, callback: (...args: unknown[]) => void): void
  hangup(reason?: string): void
  /** SDK 原生拒接（MSC2746 `m.call.reject`），仅 Ringing 状态可调用。 */
  reject?(): void
  /** SDK 通话状态（CallState 字符串值，如 `ringing` / `invite_sent`）。 */
  state?: string
  answer(audio?: boolean, video?: boolean): Promise<void>
  placeCall(audio: boolean, video: boolean): Promise<void>
  setLocalVideoMuted(muted: boolean): Promise<boolean>
  setMicrophoneMuted(muted: boolean): Promise<boolean>
  setScreensharingEnabled(enabled: boolean, opts?: { audio: boolean }): Promise<boolean>
  peerConn?: RTCPeerConnection
}

export interface VoIPCallFeed {
  stream: MediaStream
  purpose: string
  audioMuted: boolean
  videoMuted: boolean
  isLocal(): boolean
  setAudioMuted(muted: boolean): void
  setVideoMuted(muted: boolean): void
}

export interface CallInfo {
  callId: string
  roomId: string
  isVideo: boolean
  isGroup: boolean
  state: CallState
  inviteEventId?: string | undefined
  localStream?: MediaStream
  remoteStream?: MediaStream
  /** 通话 error 事件携带的原始异常，供宿主页面按 err.name 展示权限/设备引导 */
  lastError?: unknown
  participants: CallParticipant[]
}

export interface CallParticipant {
  userId: string
  displayName?: string | undefined
  avatarUrl?: string | undefined
  isMuted: boolean
  isVideoMuted: boolean
  isSpeaking: boolean
  stream?: MediaStream
}

/**
 * `reconnecting`：已接通后 ICE 断线，SDK 回到 connecting 并 restartIce()，
 * 仅在服务层把「此前已 connected」的 connecting 映射到此状态，用于 UI 重连横幅。
 */
export type CallState = 'ringing' | 'connecting' | 'connected' | 'reconnecting' | 'ended' | 'error'

export interface CallOptions {
  audio: boolean
  video: boolean
  screenshare?: boolean
}

export interface CallStats {
  bytesReceived: number
  bytesSent: number
  packetsLost: number
  jitter: number
  roundTripTime: number
}

export interface TurnServerConfig {
  username: string
  password: string
  uris: string[]
  ttl: number
}

/**
 * 通话事件的客户端视图。SDK 的 `CallEventHandlerEvent`（值 "Call.incoming"）未从任何
 * package exports 子路径导出，且 `MatrixCall` 与本地 `VoIPCall` 视图结构不兼容：
 * client 在运行时对三者都 re-emit 同一个 MatrixCall（call.js / callEventHandler.js），
 * 因此这里只针对这三条事件把监听器签名收口到 `VoIPCall`，避免调用点做类型断言。
 */
export type ClientCallEventSource = MatrixClient & {
  on(event: 'Call.incoming', listener: (call: VoIPCall) => void): void
  off(event: 'Call.incoming', listener: (call: VoIPCall) => void): void
  on(event: SdkCallEvent.Hangup, listener: (call: VoIPCall) => void): void
  off(event: SdkCallEvent.Hangup, listener: (call: VoIPCall) => void): void
  on(event: SdkCallEvent.Replaced, listener: (newCall: VoIPCall, oldCall: VoIPCall) => void): void
  off(event: SdkCallEvent.Replaced, listener: (newCall: VoIPCall, oldCall: VoIPCall) => void): void
}
