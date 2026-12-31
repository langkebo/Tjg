import { useSettingStore } from '@/stores/domains/settings/setting'
import { audioManager } from '@/utils/AudioManager'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('MessageSound')

const MESSAGE_SOUND_SRC = '/sound/message.mp3'
const MESSAGE_SOUND_ID = 'message-notification'
const MESSAGE_SEND_SOUND_SRC = `/sound/${encodeURIComponent('语音消息发送音效aigei_com.mp3')}`
const MESSAGE_SEND_SOUND_ID = 'message-send'
const DEFAULT_VOLUME_PERCENT = 80

/**
 * 复用的提示音元素。
 *
 * 原实现每次播放都 `new Audio(...)`，收到 N 条消息就创建 N 个音频元素
 * （各自持有一份解码后的资源，且旧元素只能等 GC 回收）。提示音是同一段音频、
 * 由 AudioManager 统一调度（同 id 会先复位再播放），因此复用一个元素即可。
 */
let messageAudio: HTMLAudioElement | null = null
let sendAudio: HTMLAudioElement | null = null

const getMessageAudio = (): HTMLAudioElement => {
  if (!messageAudio) {
    messageAudio = new Audio(MESSAGE_SOUND_SRC)
  }
  return messageAudio
}

const getSendAudio = (): HTMLAudioElement => {
  if (!sendAudio) {
    sendAudio = new Audio(MESSAGE_SEND_SOUND_SRC)
  }
  return sendAudio
}

const playConfiguredSound = async (audio: HTMLAudioElement, audioId: string): Promise<void> => {
  try {
    const settingStore = useSettingStore()
    // 旧版本持久化的 notification 配置可能缺少 messageSound 字段，走 getter 的默认值 true，
    // 否则升级后提示音会因 undefined 被静默关闭。
    if (!settingStore.messageSoundEnabled) {
      return
    }
    audio.volume = resolveNotificationVolume(settingStore.notification?.volume)
    await audioManager.play(audio, audioId)
  } catch (error) {
    logger.warn('播放消息音效失败:', error)
  }
}

/**
 * 把设置里的 0-100 提示音音量换算成 HTMLAudioElement 需要的 0..1。
 * 未配置（undefined）时回落默认 80，与 `getDefaultNotificationSettings()` 一致；
 * 越界值按 0..1 截断，避免 `volume` 赋值抛 IndexSizeError。
 */
export function resolveNotificationVolume(volume?: number): number {
  const percent = typeof volume === 'number' ? volume : DEFAULT_VOLUME_PERCENT
  return Math.min(1, Math.max(0, percent / 100))
}

/**
 * 播放消息提示音（桌面/移动端统一入口，由新消息通知分发路径调用）。
 *
 * 音量与开关都来自 setting store（`notification.volume` / `notification.messageSound`），
 * 因此设置页的开关与音量滑块直接作用于播放行为。
 */
export async function playMessageSound(): Promise<void> {
  await playConfiguredSound(getMessageAudio(), MESSAGE_SOUND_ID)
}

/**
 * 播放发送消息音效（消息真正发送成功后触发，桌面/移动端统一入口）。
 */
export async function playMessageSendSound(): Promise<void> {
  await playConfiguredSound(getSendAudio(), MESSAGE_SEND_SOUND_ID)
}

export function useMessageSound() {
  return { playMessageSound, playMessageSendSound }
}
