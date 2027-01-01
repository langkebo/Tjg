/**
 * VoIP 服务 — 辅助函数模块。
 *
 * 从 MatrixVoIPService 抽离，包含通话查找、统计提取、媒体设备检测、
 * TURN 服务器配置等纯函数。接收 MatrixClient 作为依赖。
 */

import { type MatrixClient, MatrixEvent } from '@/services/matrix/sdk'
import { createLogger } from '@/utils/Logger'
import type { CallInfo, CallStats, TurnServerConfig, VoIPCall } from './voipTypes'

const logger = createLogger('VoIPHelpers')

/** RTC 统计条目：标准 RTCStats 字段之外，浏览器按 report.type 附加任意指标键。 */
type RTCStatsEntry = RTCStats & { [field: string]: unknown }

/**
 * 根据 ID 获取通话实例。
 *
 * SDK 的 CallEventHandler 挂在 client.callEventHandler（属性，非方法），
 * 其 calls 字段是 Map<string, MatrixCall>。
 * 此前代码误用 client.getCallHandler()（不存在），导致恒返回 undefined。
 */
export function getCallById(callId: string, client: MatrixClient): VoIPCall | undefined {
  const calls = getCallEventHandler(client)?.calls
  return calls?.get(callId)
}

interface CallEventHandlerLike {
  calls?: Map<string, VoIPCall>
  handleCallEvent?: (event: MatrixEvent) => Promise<void>
}

function getCallEventHandler(client: MatrixClient): CallEventHandlerLike | undefined {
  const rawHandler = (client as { callEventHandler?: unknown }).callEventHandler
  if (!rawHandler || typeof rawHandler !== 'object') return undefined
  return rawHandler as CallEventHandlerLike
}

function getEventList(client: MatrixClient | null | undefined, roomId: string): MatrixEvent[] {
  if (!client || typeof client.getRoom !== 'function') return []
  return client.getRoom(roomId)?.getLiveTimeline().getEvents() ?? []
}

function isMatchingInvite(event: MatrixEvent, callId: string): boolean {
  return event.getType() === 'm.call.invite' && event.getContent<{ call_id?: string }>().call_id === callId
}

/**
 * 从主窗口房间时间线中定位 m.call.invite 事件 ID。
 * 独立 rtcCall 窗口需要该 ID 精确取回邀请事件并在本窗口的 SDK 中重建 MatrixCall。
 */
export function findCallInviteEventId(
  client: MatrixClient | null | undefined,
  roomId: string,
  callId: string
): string | undefined {
  const events = getEventList(client, roomId)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (isMatchingInvite(event, callId)) return event.getId() ?? undefined
  }
  return undefined
}

async function findInviteInTimeline(
  client: MatrixClient,
  roomId: string,
  callId: string,
  inviteEventId?: string
): Promise<MatrixEvent | undefined> {
  const events = getEventList(client, roomId)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!event) continue
    if (inviteEventId) {
      if (event.getId() !== inviteEventId) continue
    } else if (event.getType() !== 'm.call.invite' && event.getType() !== 'm.room.encrypted') {
      continue
    }
    await client.decryptEventIfNeeded(event)
    if (isMatchingInvite(event, callId)) return event
    if (inviteEventId) break
  }
  return undefined
}

const HYDRATE_READY_TIMEOUT_MS = 10_000
const HYDRATE_READY_POLL_MS = 50

function isDecryptionReady(client: MatrixClient): boolean {
  const hasCryptoProbe = typeof client.getCrypto === 'function'
  const hasSyncProbe = typeof client.getSyncState === 'function'
  if (!hasCryptoProbe && !hasSyncProbe) return true
  const syncState: string | null = hasSyncProbe ? client.getSyncState() : null
  if (syncState === 'ERROR') return true
  if (hasSyncProbe && !syncState) return false
  if (hasCryptoProbe && !client.getCrypto()) return false
  return true
}

/**
 * 等待本窗口加密模块与同步启动完成。
 *
 * 独立窗口打开时 MatrixClient 已经创建，但 Rust Crypto 初始化与 startClient 完成得稍晚；
 * 若此时立刻 fetchRoomEvent + 解密，加密事件会保持 m.room.encrypted 而无法识别为邀请。
 */
async function waitForDecryptionReady(client: MatrixClient): Promise<void> {
  const deadline = Date.now() + HYDRATE_READY_TIMEOUT_MS
  while (!isDecryptionReady(client) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, HYDRATE_READY_POLL_MS))
  }
}

/**
 * 在独立通话窗口重建主窗口收到的来电。
 *
 * 每个 Tauri 窗口有独立 MatrixClient，主窗口收到的 m.call.invite 不会自动进入
 * rtcCall 窗口；这里取回邀请事件并交给 SDK 的 CallEventHandler 重放，由 SDK 创建
 * 可接听的 MatrixCall（媒体与信令都留在当前通话窗口）。
 */
export async function hydrateIncomingCall(
  client: MatrixClient,
  callId: string,
  roomId: string,
  inviteEventId?: string
): Promise<void> {
  if (getCallById(callId, client)) return

  await waitForDecryptionReady(client)
  // 等待期间本窗口同步可能已经自行收到邀请并创建通话，无需重复重放。
  if (getCallById(callId, client)) return

  let inviteEvent = await findInviteInTimeline(client, roomId, callId, inviteEventId)
  if (!inviteEvent && inviteEventId) {
    const raw = await client.fetchRoomEvent(roomId, inviteEventId)
    const event = new MatrixEvent({
      ...raw,
      room_id: raw.room_id ?? roomId,
      event_id: raw.event_id ?? inviteEventId
    })
    await client.decryptEventIfNeeded(event)
    if (isMatchingInvite(event, callId)) inviteEvent = event
  }
  if (!inviteEvent) {
    throw new Error(`call invite not found: ${callId}`)
  }

  const handler = getCallEventHandler(client)
  if (!handler?.handleCallEvent) {
    throw new Error('call event handler unavailable')
  }
  await handler.handleCallEvent(inviteEvent)
  if (!getCallById(callId, client)) {
    throw new Error(`call not created after replay: ${callId}`)
  }
}

/**
 * 由 SDK 来电对象构造本地通话视图。
 *
 * SDK `MatrixCall` 提供 `getOpponentMember()`；未提供时按未知来电者处理。
 */
export function buildIncomingCallInfo(call: VoIPCall): CallInfo {
  const sdkCall = call as VoIPCall & { getOpponentMember?: () => { userId?: string; name?: string } | undefined }
  const opponentMember = sdkCall.getOpponentMember?.()
  const callerUserId = opponentMember?.userId ?? ''

  return {
    callId: call.callId,
    roomId: call.roomId,
    isVideo: call.type === 'video',
    isGroup: false,
    state: 'ringing',
    participants: callerUserId
      ? [
          {
            userId: callerUserId,
            displayName: opponentMember?.name,
            isMuted: false,
            isVideoMuted: false,
            isSpeaking: false
          }
        ]
      : []
  }
}

/** 从 PeerConnection 获取通话统计信息
 */
export async function getCallStatsFromPeerConn(call: VoIPCall): Promise<CallStats | null> {
  const pc = call.peerConn
  if (!pc) return null

  try {
    const stats = await pc.getStats()
    let bytesReceived = 0
    let bytesSent = 0
    let packetsLost = 0
    let jitter = 0
    let roundTripTime = 0

    stats.forEach((report: RTCStatsEntry) => {
      if (report.type === 'inbound-rtp') {
        bytesReceived += (report.bytesReceived as number) || 0
        packetsLost = (report.packetsLost as number) || 0
        jitter = (report.jitter as number) || 0
      }
      if (report.type === 'outbound-rtp') {
        bytesSent += (report.bytesSent as number) || 0
      }
      if (report.type === 'candidate-pair' && report.state === 'succeeded') {
        roundTripTime = (report.currentRoundTripTime as number) || 0
      }
    })

    return { bytesReceived, bytesSent, packetsLost, jitter, roundTripTime }
  } catch (err) {
    logger.warn('getCallStats failed:', err)
    return null
  }
}

/** 检查媒体设备权限
 */
export async function checkMediaPermissions(): Promise<{ audio: boolean; video: boolean }> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    return {
      audio: devices.some((d) => d.kind === 'audioinput'),
      video: devices.some((d) => d.kind === 'videoinput')
    }
  } catch (err) {
    logger.warn('checkMediaPermissions failed:', err)
    return { audio: false, video: false }
  }
}

/** 获取媒体设备列表
 */
export async function getMediaDeviceList(): Promise<{ audio: MediaDeviceInfo[]; video: MediaDeviceInfo[] }> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    return {
      audio: devices.filter((d) => d.kind === 'audioinput'),
      video: devices.filter((d) => d.kind === 'videoinput')
    }
  } catch (err) {
    logger.warn('getMediaDevices failed:', err)
    return { audio: [], video: [] }
  }
}

/** 获取 TURN 服务器配置
 */
export async function getTurnServerConfig(client: MatrixClient): Promise<TurnServerConfig> {
  try {
    const r = await client.getTurnServerManager().getTurnServerConfig()
    logger.info('[VoIP] 获取 TURN 服务器配置成功')
    return {
      username: r.username ?? '',
      password: r.password ?? '',
      uris: r.uris ?? [],
      ttl: r.ttl ?? 3600
    }
  } catch (err) {
    logger.error(`[VoIP] 获取 TURN 服务器配置失败: ${err}`)
    throw err
  }
}

/** 检查 TURN 服务器可用性
 */
export async function checkTurnAvailability(client: MatrixClient): Promise<{
  available: boolean
  reason?: string
  turnServer?: TurnServerConfig
}> {
  try {
    const r = await client.getTurnServerManager().getTurnServerConfig()
    const uris = r.uris ?? []

    if (uris.length === 0) {
      logger.warn('[VoIP] TURN 服务器未配置')
      return { available: false, reason: 'TURN 服务器未部署，语音通话可能在 NAT 环境下不可用' }
    }

    logger.info('[VoIP] TURN 服务器可用')
    return {
      available: true,
      turnServer: {
        username: r.username ?? '',
        password: r.password ?? '',
        uris,
        ttl: r.ttl ?? 3600
      }
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    logger.warn(`[VoIP] TURN 服务器检测失败: ${errMsg}`)
    return { available: false, reason: 'TURN 服务检测失败，语音通话功能可能受限' }
  }
}

/**
 * VoIP 能力位判定器（CAP-07）。
 *
 * 能力位 `voip` 的唯一来源是 `matrixCapabilityService.canUseVoip()`；此处用
 * resolver 注入而不是直接 import，避免 `voipHelpers` ↔ `MatrixCapabilityService`
 * 的模块循环（后者会经 `MatrixClientService` 间接依赖 media 层）。
 * 应用启动期在 `main.ts` 注册；未注册时按「能力未知」保守判定为不支持。
 */
let voipCapabilityResolver: (() => boolean) | null = null

/** 注册 VoIP 能力位判定器；传入 null 可重置（测试用）。 */
export function registerVoipCapabilityResolver(resolver: (() => boolean) | null): void {
  voipCapabilityResolver = resolver
}

/**
 * 同步读取 VoIP 能力位（未注册时按「能力未知」判定为 false）。
 *
 * 供同一能力位的其他入口（如语音消息上传）复用，保证「语音消息入口与通话入口
 * 使用同一可用性结论」（CAP-07）。
 */
export function isVoipCapabilityEnabled(): boolean {
  return voipCapabilityResolver?.() ?? false
}

/** 检查 VoIP 功能可用性
 */
export async function checkVoipAvailability(client: MatrixClient): Promise<{
  voipAvailable: boolean
  turnAvailable: boolean
  message?: string
}> {
  const turnStatus = await checkTurnAvailability(client)

  // 不再用 client.callEventHandler 自判：服务端能力位才是唯一来源。
  if (!isVoipCapabilityEnabled()) {
    return {
      voipAvailable: false,
      turnAvailable: turnStatus.available,
      message: '当前服务器不支持语音通话（VoIP）'
    }
  }

  if (!turnStatus.available) {
    return {
      voipAvailable: true,
      turnAvailable: false,
      message: turnStatus.reason || 'TURN 服务暂不可用，语音通话功能受限'
    }
  }

  return { voipAvailable: true, turnAvailable: true }
}

/**
 * QA-007：SDK `placeCall()` 内部 catch 后只 emit('error') 不 reject。
 * 捕获发起期间的首个 error 并在 placeCall 结束后抛出，避免发起失败被当作成功。
 */
export async function placeCallWithErrorCapture(call: VoIPCall, audio: boolean, video: boolean): Promise<void> {
  let placeError: unknown = null
  const onError = (...args: unknown[]) => {
    placeError ??= args[0] ?? new Error('placeCall failed')
  }
  call.on('error', onError)
  try {
    await call.placeCall(audio, video)
  } finally {
    call.off('error', onError)
  }
  if (placeError) {
    throw placeError instanceof Error ? placeError : new Error(String(placeError))
  }
}
