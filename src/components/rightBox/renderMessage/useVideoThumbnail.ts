import { convertFileSrc } from '@tauri-apps/api/core'
import { computed, ref, watch } from 'vue'
import { matrixMediaService } from '@/services/matrix/media/MatrixMediaService'
import type { MsgType, VideoBody } from '@/services/types'
import { useFileDownloadStore } from '@/stores/domains/widget/fileDownload'
import { useThumbnailCacheStore } from '@/stores/domains/widget/thumbnailCache'
import { createLogger } from '@/utils/Logger'
import { safeExistsPath } from '@/utils/PathUtil'

const logger = createLogger('VideoThumbnail')

export interface VideoThumbnailOptions {
  body: () => VideoBody | undefined
  message: () => MsgType | undefined
  resolvedThumbnailFileName: () => string
  persistVideoThumbnailPath: (absolutePath: string) => Promise<void>
}

/** 视频缩略图：解析加密/远端来源、缓存下载、本地文件校验与状态回填 */
export const useVideoThumbnail = (options: VideoThumbnailOptions) => {
  const thumbnailStore = useThumbnailCacheStore()
  const fileDownloadStore = useFileDownloadStore()
  const localVideoThumbSrc = ref<string | null>(null)

  const hasEncryptedThumbnailFile = computed(() => {
    const encryptedFile = options.body()?.thumbnailEncryptedFile
    if (!encryptedFile || typeof encryptedFile !== 'object') {
      return false
    }

    return typeof encryptedFile.url === 'string' && typeof encryptedFile.v === 'string'
  })

  const rawRemoteThumb = computed(() => (hasEncryptedThumbnailFile.value ? '' : options.body()?.thumbUrl || ''))
  const remoteThumbSrc = computed(() => {
    const raw = rawRemoteThumb.value
    if (!raw) return ''
    if (!raw.startsWith('mxc://') && !/^https?:\/\//i.test(raw)) return raw
    return matrixMediaService.getMediaDisplayUrl(raw) || ''
  })
  const downloadKey = computed(() => rawRemoteThumb.value || '')
  const displayThumbSrc = computed(() => localVideoThumbSrc.value || remoteThumbSrc.value || '')

  const requestVideoThumbnailDownload = () => {
    const message = options.message()
    if (!downloadKey.value || !message) return
    void thumbnailStore
      .enqueueThumbnail({ url: downloadKey.value, msgId: message.id, roomId: message.roomId, kind: 'video' })
      .then((path) => {
        if (!path) return
        localVideoThumbSrc.value = convertFileSrc(path)
      })
  }

  const ensureLocalVideoThumbnail = async () => {
    const body = options.body()
    const encryptedThumb = body?.thumbnailEncryptedFile
    if (hasEncryptedThumbnailFile.value && encryptedThumb) {
      try {
        if (body.thumbnailPath) {
          const existsFlag = await safeExistsPath(body.thumbnailPath)
          if (existsFlag) {
            localVideoThumbSrc.value = convertFileSrc(body.thumbnailPath)
            return
          }
        }

        const absolutePath = await fileDownloadStore.downloadEncryptedFile(
          encryptedThumb.url,
          options.resolvedThumbnailFileName(),
          encryptedThumb
        )
        if (absolutePath) {
          localVideoThumbSrc.value = convertFileSrc(absolutePath)
          await options.persistVideoThumbnailPath(absolutePath)
        }
        return
      } catch (error) {
        logger.error('Failed to download encrypted video thumbnail:', error)
        localVideoThumbSrc.value = null
        return
      }
    }

    const localPath = body?.thumbnailPath
    if (!localPath) {
      localVideoThumbSrc.value = null
      return
    }

    try {
      const existsFlag = await safeExistsPath(localPath)
      if (existsFlag) {
        localVideoThumbSrc.value = convertFileSrc(localPath)
        return
      }
    } catch (error) {
      logger.warn('Failed to check thumbnail file:', error)
    }

    localVideoThumbSrc.value = null
    thumbnailStore.invalidate(downloadKey.value)
    requestVideoThumbnailDownload()
  }

  watch(
    () => options.body()?.thumbnailPath,
    () => {
      void ensureLocalVideoThumbnail()
    },
    { immediate: true }
  )

  watch(
    () => downloadKey.value,
    () => {
      if (!options.body()?.thumbnailPath) {
        requestVideoThumbnailDownload()
      }
    }
  )

  return {
    hasEncryptedThumbnailFile,
    localVideoThumbSrc,
    downloadKey,
    displayThumbSrc,
    requestVideoThumbnailDownload,
    ensureLocalVideoThumbnail
  }
}
