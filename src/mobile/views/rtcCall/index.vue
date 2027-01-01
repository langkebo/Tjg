<template>
  <div class="rtc-call-mobile" :class="{ 'is-video': isVideo }">
    <!-- 远端音频统一由隐藏 audio 播放（语音/视频共用），video 仅负责画面 -->
    <audio ref="remoteAudioRef" class="remote-audio" autoplay playsinline />
    <!-- 来电界面 -->
    <div v-if="isIncoming && !isCallActive" class="incoming-call-screen">
      <div class="caller-info">
        <van-image round width="80" height="80" :src="remoteAvatarUrl" class="caller-avatar" />
        <span class="caller-name">{{ peerDisplayName }}</span>
        <span class="call-type-label">
          {{ isVideo ? t('voip.incoming.video_call') : t('voip.incoming.voice_call') }}
        </span>
      </div>
      <div class="incoming-actions">
        <van-button round class="btn-decline" :aria-label="t('voip.incoming.decline')" @click="handleDecline">
          <van-icon name="close" size="24" />
        </van-button>
        <van-button
          round
          type="primary"
          class="btn-answer"
          :aria-label="t('voip.incoming.answer')"
          @click="handleAnswer">
          <van-icon name="phone-o" size="24" />
        </van-button>
      </div>
    </div>

    <!-- 去电界面 -->
    <div v-else-if="!isIncoming && !isCallActive" class="outgoing-call-screen">
      <div class="caller-info">
        <van-image round width="80" height="80" :src="remoteAvatarUrl" class="caller-avatar" />
        <span class="caller-name">{{ peerDisplayName }}</span>
        <span class="call-state-text">{{ t('voip.states.ringing_outgoing') }}</span>
      </div>
      <div class="outgoing-actions">
        <van-button round class="btn-cancel" :aria-label="t('voip.outgoing.cancel')" @click="handleCancel">
          <van-icon name="close" size="24" />
        </van-button>
      </div>
    </div>

    <!-- 通话中界面 -->
    <div v-else class="active-call-screen">
      <RtcCallStatusOverlay
        :peer-name="peerDisplayName"
        :reconnecting="isReconnecting"
        :avatar-url="remoteAvatarUrl"
        :is-video="isVideo" />
      <template v-if="isVideo">
        <div class="video-container">
          <video ref="remoteVideoRef" class="remote-video" autoplay playsinline muted />
          <video ref="localVideoRef" class="local-video" autoplay playsinline muted />
        </div>
      </template>

      <RtcCallActionBar
        :muted="isAudioMuted"
        :camera-enabled="isVideo"
        :speaker-on="isSpeakerOn"
        :is-screensharing="isScreensharing"
        @toggle-mute="toggleMute"
        @toggle-camera="handleSwitchCamera"
        @toggle-screenshare="toggleScreenshare"
        @toggle-speaker="toggleSpeaker"
        @hangup="handleHangup" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { showDialog } from 'vant'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { useVoIPCallFlow } from '@/composables/useVoIPCallFlow'
import {
  CALL_RINGTONE_INCOMING_SRC,
  CALL_RINGTONE_OUTGOING_SRC,
  useCallRingtone
} from '@/mobile/composables/useCallRingtone'
import { setCallAudioRoute } from '@/mobile/platform/callAudioRoute'
import router from '@/router'
import { profileService } from '@/services/matrix/user/MatrixProfileService'
import { AvatarUtils } from '@/utils/AvatarUtils'
import { createLogger } from '@/utils/Logger'
import { classifyMediaError, type MediaErrorTarget, resolveMediaErrorText } from './mediaError'
import RtcCallActionBar from './RtcCallActionBar.vue'
import RtcCallStatusOverlay from './RtcCallStatusOverlay.vue'

const logger = createLogger('RtcCallMobile')
const { t } = useI18n()
const { showFeedback } = useActionFeedback()

const props = defineProps<{
  callId: string
  roomId?: string
  isVideo: boolean
  isIncoming: boolean
  remoteUser?: {
    userId: string
    displayName?: string
    avatarUrl?: string
  }
}>()

const emit = defineEmits<{
  (e: 'reject'): void
  (e: 'close'): void
  (e: 'answer'): void
}>()

// --- VoIP call flow ---
// callId 由路由层从 query 映射（来电透传）；去电时页面自己发起通话
const initialCallId = props.callId?.trim() || undefined
const {
  callInfo,
  isAudioMuted,
  isSpeakerOn,
  isScreensharing,
  state,
  lastError,
  toggleSpeaker,
  startCall,
  toggleMute,
  toggleScreenshare,
  answerCall,
  rejectCall,
  hangup
} = useVoIPCallFlow({
  // exactOptionalPropertyTypes 下可选属性不接受显式 undefined，缺省时整体省略
  ...(initialCallId ? { initialCallId } : {}),
  ...(props.roomId ? { initialRoomId: props.roomId } : {}),
  // 移动端默认走听筒，用户点击扬声器后再切外放，避免两台手机靠近互相拾音啸叫
  defaultSpeakerOn: false
})

// 响铃期间循环播放提示音：来电用铃声并振动，去电用拨号回铃音（不振动），接通/挂断即停
useCallRingtone(() => state.value === 'ringing', {
  src: props.isIncoming ? CALL_RINGTONE_INCOMING_SRC : CALL_RINGTONE_OUTGOING_SRC,
  vibrate: props.isIncoming
})

// --- Refs ---
const remoteAudioRef = ref<HTMLAudioElement>()
const remoteVideoRef = ref<HTMLVideoElement>()
const localVideoRef = ref<HTMLVideoElement>()
const cameraFacingMode = ref<'user' | 'environment'>('user')

// --- Computed streams from callInfo ---
const localStream = computed(() => callInfo.value?.localStream ?? null)
const remoteStream = computed(() => callInfo.value?.remoteStream ?? null)

const isReconnecting = computed(() => callInfo.value?.state === 'reconnecting')

/** 刷新页面后路由只带 remoteUserId，资料需回查（Q-8） */
const remoteProfile = ref<{ displayName?: string; avatarUrl?: string } | null>(null)

const remoteUserId = computed(() => props.remoteUser?.userId || '')
const remoteAvatarUrl = computed(() =>
  AvatarUtils.getAvatarUrl(props.remoteUser?.avatarUrl || remoteProfile.value?.avatarUrl || '')
)
const peerDisplayName = computed(
  () => props.remoteUser?.displayName || remoteProfile.value?.displayName || remoteUserId.value || ''
)

async function resolveRemoteProfile() {
  if (props.remoteUser?.displayName && props.remoteUser?.avatarUrl) return
  if (!remoteUserId.value) return

  try {
    const profile = await profileService.getProfile(remoteUserId.value)
    remoteProfile.value = {
      ...(profile.displayname ? { displayName: profile.displayname } : {}),
      ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {})
    }
  } catch (error) {
    logger.warn('Failed to fetch remote user profile', error)
  }
}

const isCallActive = computed(() => {
  const currentState = callInfo.value?.state
  return currentState === 'connected' || currentState === 'connecting' || currentState === 'reconnecting'
})

// 接通后进入 Android 通话音频模式，并按扬声器开关切换听筒/外放；离开通话态恢复默认
watch(
  [isCallActive, isSpeakerOn],
  ([active, speakerOn]) => {
    void setCallAudioRoute(active, active ? speakerOn : false)
  },
  { immediate: true }
)

// --- Stream binding ---
const playRemoteAudio = (audio: HTMLAudioElement | undefined, remote: MediaStream | null) => {
  if (!audio) return
  if (audio.srcObject !== remote) audio.srcObject = remote
  if (!remote) {
    audio.pause()
    return
  }
  try {
    const result = audio.play()
    if (result && typeof result.catch === 'function') {
      result.catch((error) => logger.warn('Failed to play remote audio', error))
    }
  } catch (error) {
    logger.warn('Failed to play remote audio', error)
  }
}

const bindStreamsToMedia = () => {
  const local = localStream.value
  const remote = remoteStream.value
  if (localVideoRef.value) localVideoRef.value.srcObject = local
  if (remoteVideoRef.value) remoteVideoRef.value.srcObject = remote
  playRemoteAudio(remoteAudioRef.value, remote)
}

// 远端流同时绑定 audio（通话声音）与 video（仅画面，已 muted 防止双路出声）。
// flush:'post' 保证 active-call 分支的 video 元素渲染完成后再绑定；audio 常驻根节点。
// immediate 在 setup 阶段执行时模板 ref 尚未赋值，因此挂载后再绑定一次，覆盖“进入页面时流已就绪”的场景。
watch([localStream, remoteStream, isCallActive], bindStreamsToMedia, { immediate: true, flush: 'post' })
onMounted(() => {
  bindStreamsToMedia()
})

// --- Actions ---

/**
 * 把媒体设备异常按 err.name 分类成可读引导弹窗。
 * 返回 false 表示不是权限/设备类错误（调用方已自行兜底提示）。
 */
const showMediaErrorDialog = async (err: unknown, target: MediaErrorTarget): Promise<boolean> => {
  const kind = classifyMediaError(err)
  if (kind === 'unknown') return false
  const { messageKey, guideKey } = resolveMediaErrorText(kind, target)
  const message = guideKey ? `${t(messageKey)}\n${t(guideKey)}` : t(messageKey)
  await showDialog({
    message,
    messageAlign: 'left',
    confirmButtonText: t('common.close'),
    closeOnClickOverlay: false
  }).catch(() => {})
  return true
}

// 发起/通话错误可能同时由 startCall 返回 false 与 state=error 两条路径触发，
// 复用同一个弹窗任务，确保权限/设备类错误只展示一次可读引导。
let callErrorDialogTask: Promise<void> | null = null
const showCallErrorDialog = (fallbackKey: string): Promise<void> => {
  if (callErrorDialogTask) return callErrorDialogTask
  callErrorDialogTask = (async () => {
    const handled = await showMediaErrorDialog(lastError.value, props.isVideo ? 'av' : 'mic')
    if (!handled) {
      await showDialog({
        message: t(fallbackKey),
        confirmButtonText: t('common.close'),
        closeOnClickOverlay: false
      }).catch(() => {})
    }
  })()
  return callErrorDialogTask
}

const handleSwitchCamera = async () => {
  const stream = callInfo.value?.localStream
  if (!stream) {
    return
  }

  try {
    // Stop and remove current video track
    const videoTrack = stream.getVideoTracks()[0]
    if (videoTrack) {
      videoTrack.stop()
      stream.removeTrack(videoTrack)
    }

    // Toggle facing mode
    const newFacingMode = cameraFacingMode.value === 'user' ? 'environment' : 'user'
    const newStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: newFacingMode },
      audio: false
    })

    const newVideoTrack = newStream.getVideoTracks()[0]
    if (newVideoTrack) {
      stream.addTrack(newVideoTrack)
      cameraFacingMode.value = newFacingMode
    }

    logger.info(`Camera switched to: ${newFacingMode}`)
  } catch (err) {
    logger.error('Camera switch failed:', err)
    await showMediaErrorDialog(err, 'camera')
  }
}

// 本地挂断/拒接与远端结束都会走到这里，guard 保证只导航一次
let hasLeft = false
const leaveCallPage = () => {
  if (hasLeft) return
  hasLeft = true
  if (window.history.state?.back) {
    router.back()
    return
  }
  router.replace('/mobile/message')
}

// 远端挂断时直接回退；通话出错先给出可读原因（用户点“关闭”后再回退）
watch(state, async (next) => {
  if (next === 'ended') {
    emit('close')
    leaveCallPage()
    return
  }
  if (next === 'error') {
    await showCallErrorDialog('voip.errors.call_failed')
    emit('close')
    leaveCallPage()
  }
})

const handleDecline = async () => {
  await rejectCall()
  emit('reject')
  emit('close')
  leaveCallPage()
}

const handleAnswer = async () => {
  if (!initialCallId) {
    // 路由未透传 callId 时没有可接听的 Matrix 通话，明确告知而不是静默失败
    showFeedback(t('voip.errors.answer_failed'), 'error')
    return
  }
  const answered = await answerCall(undefined, { audio: true, video: props.isVideo })
  if (!answered) {
    await showMediaErrorDialog(lastError.value, props.isVideo ? 'av' : 'mic')
    return
  }
  emit('answer')
}

const handleCancel = async () => {
  await hangup()
  emit('reject')
  emit('close')
  leaveCallPage()
}

const handleHangup = async () => {
  await hangup()
  emit('close')
  leaveCallPage()
}

// 去电：调用方只负责跳转并把 roomId / callType 放进 query，通话必须由本页发起
onMounted(async () => {
  void resolveRemoteProfile()

  if (props.isIncoming || initialCallId || !props.roomId) {
    return
  }
  const started = await startCall(props.roomId, { audio: true, video: props.isVideo })
  if (!started) {
    // QA-007：非媒体类发起失败（SDK 内部错误等）也必须给出可读弹窗，不允许静默退出或停在“正在呼叫…”
    await showCallErrorDialog('voip.errors.start_failed')
    leaveCallPage()
  }
})

// --- Cleanup on unmount ---
// 必须在 DOM 卸载前清理：onUnmounted 阶段模板 ref 已被置空，无法暂停远端音频
onBeforeUnmount(() => {
  // 卸载后 startCall 才 rejected（如页面已被返回键关闭）时，续体不能再触发一次回退
  hasLeft = true
  void setCallAudioRoute(false, false)
  if (localVideoRef.value) {
    localVideoRef.value.srcObject = null
  }
  if (remoteVideoRef.value) {
    remoteVideoRef.value.srcObject = null
  }
  if (remoteAudioRef.value) {
    remoteAudioRef.value.pause()
    remoteAudioRef.value.srcObject = null
  }
})
</script>

<style scoped lang="scss" src="./rtcCall.scss"></style>
