import { onUnmounted, watch } from 'vue'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('CallRingtone')

export const CALL_RINGTONE_INCOMING_SRC = '/sound/tjg_bell.mp3'
export const CALL_RINGTONE_OUTGOING_SRC = '/sound/tukuppt_ec483046fcf34117e632c19be64d0672.mp3'
const RINGTONE_VOLUME = 0.8
const VIBRATE_INTERVAL_MS = 2000
const VIBRATE_DURATION_MS = 600

interface RingtoneToken {
  src: string
  vibrate: boolean
}

export interface CallRingtoneOptions {
  /** 铃声资源路径，默认来电铃声 */
  src?: string
  /** 是否同步振动（仅来电需要，去电回铃音不振动） */
  vibrate?: boolean
}

const ringtoneAudios = new Map<string, HTMLAudioElement>()
let vibrateTimer: ReturnType<typeof setInterval> | null = null
const activeTokens = new Map<symbol, RingtoneToken>()

const startVibration = () => {
  if (vibrateTimer) return
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return
  const vibrate = () => {
    try {
      navigator.vibrate(VIBRATE_DURATION_MS)
    } catch (error) {
      logger.warn('Failed to vibrate for incoming call:', error)
    }
  }
  vibrate()
  vibrateTimer = setInterval(vibrate, VIBRATE_INTERVAL_MS)
}

const stopVibration = () => {
  if (vibrateTimer) {
    clearInterval(vibrateTimer)
    vibrateTimer = null
  }
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(0)
    } catch {
      // ignore
    }
  }
}

const getAudio = (src: string): HTMLAudioElement | null => {
  if (typeof Audio === 'undefined') return null
  let audio = ringtoneAudios.get(src)
  if (!audio) {
    audio = new Audio(src)
    audio.loop = true
    audio.volume = RINGTONE_VOLUME
    ringtoneAudios.set(src, audio)
  }
  return audio
}

const startAudio = (src: string) => {
  const audio = getAudio(src)
  if (!audio?.paused) return
  try {
    const result = audio.play()
    // jsdom/部分 WebView 的 play() 可能不返回 Promise
    if (result && typeof result.catch === 'function') {
      result.catch((error: unknown) => logger.warn('Failed to play call ringtone:', error))
    }
  } catch (error) {
    logger.warn('Failed to play call ringtone:', error)
  }
}

const stopAudio = (src: string) => {
  const audio = ringtoneAudios.get(src)
  if (!audio) return
  try {
    audio.pause()
    audio.currentTime = 0
  } catch (error) {
    logger.warn('Failed to stop call ringtone:', error)
  }
}

const acquireRingtone = (token: symbol, tone: RingtoneToken) => {
  activeTokens.set(token, tone)
  startAudio(tone.src)
  if (tone.vibrate) startVibration()
}

const releaseRingtone = (token: symbol) => {
  const tone = activeTokens.get(token)
  if (!tone) return
  activeTokens.delete(token)
  const sameSrcActive = Array.from(activeTokens.values()).some((item) => item.src === tone.src)
  if (!sameSrcActive) stopAudio(tone.src)
  const vibrateActive = Array.from(activeTokens.values()).some((item) => item.vibrate)
  if (!vibrateActive) stopVibration()
}

/**
 * 移动端来电/去电响铃提示（循环铃声 + 可选振动）。
 *
 * 按资源路径共享播放器 + token 引用计数：来电浮层与通话页可能同时处于响铃态，
 * 同资源复用同一个 <audio> 避免叠响；来电使用来电铃声并振动，去电使用拨号回铃音且不振动。
 */
export function useCallRingtone(isRinging: () => boolean, options: CallRingtoneOptions = {}): void {
  const token = Symbol('call-ringtone')
  const tone: RingtoneToken = {
    src: options.src ?? CALL_RINGTONE_INCOMING_SRC,
    vibrate: options.vibrate ?? true
  }

  watch(
    isRinging,
    (ringing) => {
      if (ringing) {
        acquireRingtone(token, tone)
      } else {
        releaseRingtone(token)
      }
    },
    { immediate: true }
  )

  onUnmounted(() => {
    releaseRingtone(token)
  })
}
