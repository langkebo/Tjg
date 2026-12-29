import { type Component, computed, defineAsyncComponent, type Ref } from 'vue'
import { MsgEnum } from '@/enums'
import Announcement from './Announcement.vue'
import AudioCall from './AudioCall.vue'
import Beacon from './Beacon.vue'
import Emoji from './Emoji.vue'
import File from './File.vue'
import Image from './Image.vue'
import LinkPreview from './LinkPreview.vue'
import Location from './Location.vue'
import MergeMessage from './MergeMessage.vue'
import RecallMessage from './special/RecallMessage.vue'
import SystemMessage from './special/SystemMessage.vue'
import Text from './Text.vue'
import Video from './Video.vue'
import VideoCall from './VideoCall.vue'
import Voice from './Voice.vue'

const BeaconMobile = defineAsyncComponent(() => import('#/components/chat-room/BeaconMessage.vue'))
const LocationMobile = defineAsyncComponent(() => import('#/components/chat-room/LocationMessage.vue'))
const BotMessage = defineAsyncComponent(() => import('./special/BotMessage.vue'))

/** 构建消息类型到渲染组件的映射，移动端覆盖位置与 beacon 组件。 */
export function createRenderMessageComponents(isMobileRef: Ref<boolean>) {
  // 移动端/桌面端位置与 beacon 渲染组件选择收拢到单一 computed（平台常量，运行时不变），
  // 与 ThreadIndicator 的移动端覆盖模式一致，避免在 componentMap 里散落平台内联分支。
  const LocationComponent = computed(() => (isMobileRef.value ? LocationMobile : Location))
  const BeaconComponent = computed(() => (isMobileRef.value ? BeaconMobile : Beacon))

  return computed<Partial<Record<MsgEnum, Component>>>(() => ({
    [MsgEnum.TEXT]: Text,
    [MsgEnum.IMAGE]: Image,
    [MsgEnum.EMOJI]: Emoji,
    [MsgEnum.VIDEO]: Video,
    [MsgEnum.VOICE]: Voice,
    [MsgEnum.FILE]: File,
    [MsgEnum.NOTICE]: Announcement,
    [MsgEnum.VIDEO_CALL]: VideoCall,
    [MsgEnum.AUDIO_CALL]: AudioCall,
    [MsgEnum.SYSTEM]: SystemMessage,
    [MsgEnum.RECALL]: RecallMessage,
    [MsgEnum.BOT]: BotMessage,
    [MsgEnum.MERGE]: MergeMessage,
    [MsgEnum.LOCATION]: LocationComponent.value,
    [MsgEnum.BEACON]: BeaconComponent.value,
    [MsgEnum.LINK_PREVIEW]: LinkPreview
  }))
}

/** 需要特殊气泡布局的媒体/内容类型。 */
export const isSpecialMsgType = (type: number): boolean => {
  return (
    type === MsgEnum.IMAGE ||
    type === MsgEnum.EMOJI ||
    type === MsgEnum.NOTICE ||
    type === MsgEnum.VIDEO ||
    type === MsgEnum.FILE ||
    type === MsgEnum.MERGE ||
    type === MsgEnum.LOCATION
  )
}

/** 判断消息类型是否需要外层聊天气泡。 */
export const hasBubble = (type: MsgEnum) => {
  return !(type === MsgEnum.RECALL || type === MsgEnum.SYSTEM || type === MsgEnum.BOT)
}
