<template>
  <div class="more-panel h-15rem w-full">
    <div class="more-grid">
      <div
        v-for="item in options"
        :key="item.type"
        v-show="item.isShow()"
        class="more-item"
        role="button"
        :aria-label="t(item.labelKey)"
        @click="handleClickIcon(item)">
        <span class="more-item__icon">
          <!-- 文件：原生选择器 -->
          <van-uploader v-if="item.type === 'file'" accept="*/*" multiple :after-read="afterReadFile">
            <svg class="h-24px w-24px iconpark-icon" aria-hidden="true">
              <use :href="`#${item.icon}`"></use>
            </svg>
          </van-uploader>

          <!-- 图片：原生选择器 -->
          <van-uploader v-else-if="item.type === 'image'" accept="image/*" multiple :after-read="afterReadImage">
            <svg class="h-24px w-24px iconpark-icon" aria-hidden="true">
              <use :href="`#${item.icon}`"></use>
            </svg>
          </van-uploader>

          <!-- 视频消息：原生选择器 -->
          <van-uploader v-else-if="item.type === 'video-message'" accept="video/*" :after-read="afterReadVideo">
            <svg class="h-24px w-24px iconpark-icon" aria-hidden="true">
              <use :href="`#${item.icon}`"></use>
            </svg>
          </van-uploader>

          <!-- 其他入口：普通图标 -->
          <svg v-else class="h-24px w-24px iconpark-icon" aria-hidden="true">
            <use :href="`#${item.icon}`"></use>
          </svg>
        </span>

        <span class="more-item__label">{{ t(item.labelKey) }}</span>
      </div>
    </div>

    <van-popup v-model:show="pickRtcCall" position="bottom" round class="rtc-sheet">
      <div class="rtc-sheet__list">
        <button type="button" class="rtc-sheet__item" @click="startVideoCall">
          {{ t('mobile_chat.input_panel.video_call') }}
        </button>
        <button type="button" class="rtc-sheet__item" @click="startAudioCall">
          {{ t('mobile_chat.input_panel.audio_call') }}
        </button>
        <button type="button" class="rtc-sheet__item rtc-sheet__item--cancel" @click="pickRtcCall = false">
          {{ t('common.cancel') }}
        </button>
      </div>
    </van-popup>
  </div>
</template>

<script setup lang="ts">
import type { UploaderFileListItem } from 'vant'
import { useI18n } from 'vue-i18n'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import type { CallTypeEnum } from '@/enums'
import { CallTypeEnum as CallTypeEnumValue, MsgEnum } from '@/enums'
import router from '@/router'
import { useServerCapability } from '@/services/matrix/MatrixCapabilityService'
import { useSettingStore } from '@/stores/domains/settings/setting'
import { useGlobalStore } from '@/stores/domains/widget/global'
import { getMessageTypeByFile } from '@/utils/FileType'

const { t } = useI18n()
const { showFeedback } = useActionFeedback()

const globalStore = useGlobalStore()
const settingStore = useSettingStore()

// 语音/视频通话入口依赖服务端 voip 能力；群聊（无 detailId）暂无一对一通话目标，不展示入口（QA-008）
const canUseVoip = useServerCapability().canUseVoip
const canShowVoipEntry = () => canUseVoip.value && Boolean(globalStore.currentSession?.detailId)

const pickRtcCall = ref(false)

// 对齐原型《移动端聊天输入栏》九宫格：图片 / 文件 / 视频消息 / 语音 / 视频 / 链接预览
// 图片 / 文件 / 视频消息的点击由上方 van-uploader 的 after-read 接管，这里 onClick 仅占位保持配置结构一致
const options = ref([
  { type: 'image', labelKey: 'mobile_chat.input_panel.image', icon: 'photo', onClick: () => {}, isShow: () => true },
  { type: 'file', labelKey: 'mobile_chat.input_panel.file', icon: 'file', onClick: () => {}, isShow: () => true },
  {
    type: 'video-message',
    labelKey: 'mobile_chat.input_panel.video_message',
    icon: 'video-one',
    onClick: () => {},
    isShow: () => true
  },
  {
    type: 'voice',
    labelKey: 'mobile_chat.input_panel.voice',
    icon: 'voice',
    onClick: () => {
      pickRtcCall.value = true
    },
    isShow: canShowVoipEntry
  },
  {
    type: 'video',
    labelKey: 'mobile_chat.input_panel.video',
    icon: 'video-one',
    onClick: () => {
      pickRtcCall.value = true
    },
    isShow: canShowVoipEntry
  },
  {
    type: 'link',
    labelKey: 'mobile_chat.input_panel.link_preview',
    icon: 'link',
    onClick: () => {
      emit('linkPreview')
    },
    isShow: () => settingStore.linkPreviewEnabled
  }
])

type PanelOption = (typeof options.value)[number]

const handleClickIcon = (item: PanelOption) => {
  item.onClick()
}

const startCall = (callType: CallTypeEnum) => {
  const currentSession = globalStore.currentSession
  if (!currentSession?.detailId) {
    pickRtcCall.value = false
    showFeedback(t('hooks.window.group_call_not_supported'), 'warning')
    return
  }
  router.push({
    path: `/mobile/rtcCall`,
    query: {
      remoteUserId: currentSession.detailId,
      roomId: globalStore.currentSessionRoomId,
      callType: callType
    }
  })
}

const startVideoCall = () => {
  startCall(CallTypeEnumValue.VIDEO)
}

const startAudioCall = () => {
  startCall(CallTypeEnumValue.AUDIO)
}

const emit = defineEmits<{
  (e: 'sendFiles', files: File[]): void
  (e: 'linkPreview'): void
}>()

const selectedFiles = ref<File[]>([])

const uploadFileList = ref<
  {
    url: string
    status: 'uploading' | 'failed' | 'done'
    message: string
  }[]
>([])

const afterReadFile = (fileList: UploaderFileListItem | UploaderFileListItem[]) => {
  const imageTypes = ['image/jpeg', 'image/png', 'image/gif']
  const files = Array.isArray(fileList) ? fileList : [fileList]

  for (const file of files) {
    const rawFile = file.file

    if (!rawFile) {
      continue
    }

    if (imageTypes.includes(rawFile.type)) {
      continue
    }

    selectedFiles.value.push(rawFile)
    uploadFileList.value.push({
      url: file.url as string,
      status: 'done',
      message: 'pending-upload-non-image'
    })
  }

  if (selectedFiles.value.length > 0) {
    emit('sendFiles', [...selectedFiles.value])
    selectedFiles.value = []
    uploadFileList.value = []
  }
}

const afterReadVideo = (fileList: UploaderFileListItem | UploaderFileListItem[]) => {
  const files = Array.isArray(fileList) ? fileList : [fileList]

  for (const file of files) {
    const rawFile = file.file
    if (!rawFile) continue
    if (getMessageTypeByFile(rawFile) !== MsgEnum.VIDEO) {
      if (!Array.isArray(fileList)) {
        showFeedback(t('mobile_chat.input_panel.only_video'), 'warning')
      }
      continue
    }
    selectedFiles.value.push(rawFile)
    uploadFileList.value.push({
      url: file.url as string,
      status: 'done',
      message: 'pending-upload-video'
    })
  }

  if (selectedFiles.value.length > 0) {
    emit('sendFiles', [...selectedFiles.value])
    selectedFiles.value = []
    uploadFileList.value = []
  }
}

const afterReadImage = (fileList: UploaderFileListItem | UploaderFileListItem[]) => {
  const validTypes = ['image/jpeg', 'image/png', 'image/gif']
  const files = Array.isArray(fileList) ? fileList : [fileList]

  for (const file of files) {
    const rawFile = file.file

    if (!rawFile) {
      continue
    }

    if (!validTypes.includes(rawFile.type)) {
      if (!Array.isArray(fileList)) {
        showFeedback(t('mobile_chat.input_panel.only_image'), 'warning')
      }
      continue
    }

    selectedFiles.value.push(rawFile)
    uploadFileList.value.push({
      url: file.url as string,
      status: 'done',
      message: 'pending-upload'
    })
  }

  if (selectedFiles.value.length > 0) {
    emit('sendFiles', [...selectedFiles.value])
    selectedFiles.value = []
    uploadFileList.value = []
  }
}
</script>

<style scoped lang="scss" src="./panelMore.scss"></style>
