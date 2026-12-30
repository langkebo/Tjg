import { appCacheDir, join } from '@tauri-apps/api/path'
import { writeFile } from '@tauri-apps/plugin-fs'
import { AppException } from '@/common/exception'
import { createLogger } from '@/utils/Logger'
import { getCacheBaseDir } from '@/utils/PathUtil'
import { isDesktop } from '@/utils/PlatformConstants'
import { invokeWithResult } from '@/utils/TauriInvokeHandler'
import { removeTempFile } from '@/utils/TempFileManager'

const logger = createLogger('VideoThumbnail')

export interface VideoThumbnailResult {
  thumbnail: File
  durationMs: number
}

interface RustVideoThumbnailInfo {
  thumbnail_base64: string
  width: number
  height: number
  duration?: number
}

const normalizeDurationMs = (seconds: unknown): number => {
  const value = Number(seconds)
  return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) : 0
}

// 压缩缩略图至给定尺寸与质量，保持比例，返回压缩后的 File
const compressThumbnail = async (
  file: File,
  maxWidth: number = 300,
  maxHeight: number = 150,
  quality: number = 0.6
): Promise<File> => {
  return new Promise((resolve, reject) => {
    const img = new Image()
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')!

    img.onload = () => {
      let { width, height } = img

      if (width > height) {
        if (width > maxWidth) {
          height = (height * maxWidth) / width
          width = maxWidth
        }
      } else {
        if (height > maxHeight) {
          width = (width * maxHeight) / height
          height = maxHeight
        }
      }

      canvas.width = width
      canvas.height = height

      ctx.drawImage(img, 0, 0, width, height)

      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(new File([blob], file.name, { type: 'image/jpeg' }))
          } else {
            reject(new AppException('缩略图压缩失败'))
          }
        },
        'image/jpeg',
        quality
      )
    }

    img.onerror = () => {
      reject(new AppException('缩略图加载失败'))
    }

    img.src = URL.createObjectURL(file)
  })
}

// 使用浏览器能力截取视频首帧生成缩略图，作为无 Rust 支持时的兜底方案
const getLocalVideoThumbnail = async (file: File): Promise<VideoThumbnailResult> => {
  const url = URL.createObjectURL(file)
  let durationSeconds = 0
  try {
    const blob = await new Promise<Blob>((resolve, reject) => {
      const video = document.createElement('video')
      video.preload = 'metadata'
      video.src = url
      video.onloadedmetadata = () => {
        durationSeconds = Number.isFinite(video.duration) ? video.duration : 0
        video.currentTime = Math.min(0.1, video.duration || 0.1)
      }
      video.onseeked = () => {
        const canvas = document.createElement('canvas')
        canvas.width = video.videoWidth
        canvas.height = video.videoHeight
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          reject(new AppException('生成视频缩略图失败: 无法获取画布上下文'))
          return
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
        canvas.toBlob(
          (blobResult) => {
            if (blobResult) {
              resolve(blobResult)
            } else {
              reject(new AppException('生成视频缩略图失败: 画布转换失败'))
            }
          },
          'image/jpeg',
          0.8
        )
      }
      video.onerror = () => reject(new AppException('生成视频缩略图失败: 无法加载视频'))
    })

    const fallbackFile = new File([blob], 'thumbnail.jpg', { type: 'image/jpeg' })
    const thumbnail = await compressThumbnail(fallbackFile)
    return { thumbnail, durationMs: normalizeDurationMs(durationSeconds) }
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** 缩略图生成超时（毫秒）：部分 WebView 的 canvas.toBlob/视频事件可能永不回调，超时后按无缩略图发送 */
const VIDEO_THUMBNAIL_TIMEOUT_MS = 3000

const buildThumbnailResult = async (thumbnailInfo: RustVideoThumbnailInfo): Promise<VideoThumbnailResult> => {
  const binaryString = atob(thumbnailInfo.thumbnail_base64)
  const bytes = new Uint8Array(binaryString.length)
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i)
  }

  const thumbnailBlob = new Blob([bytes], { type: 'image/jpeg' })
  const thumbnailFile = new File([thumbnailBlob], 'thumbnail.jpg', { type: 'image/jpeg' })
  return {
    thumbnail: await compressThumbnail(thumbnailFile),
    durationMs: normalizeDurationMs(thumbnailInfo.duration)
  }
}

const withThumbnailTimeout = <T>(task: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    task,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AppException('生成视频缩略图超时')), VIDEO_THUMBNAIL_TIMEOUT_MS)
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

// 生成视频缩略图与时长：优先调用 Rust 获取首帧，失败或移动端则回退前端截帧
const generateVideoThumbnailWithMetadataInner = async (file: File): Promise<VideoThumbnailResult> => {
  // `get_video_thumbnail` 仅注册在桌面端；移动端直接前端截帧，避免大文件临时落盘与路径基准不一致
  if (!isDesktop()) {
    return await getLocalVideoThumbnail(file)
  }

  const tempPath = `temp-video-${Date.now()}-${file.name}`
  const baseDir = getCacheBaseDir()
  let tempWritten = false

  try {
    const arrayBuffer = await file.arrayBuffer()
    const uint8Array = new Uint8Array(arrayBuffer)
    await writeFile(tempPath, uint8Array, { baseDir })
    tempWritten = true
    const fullPath = await join(await appCacheDir(), tempPath)

    const result = await invokeWithResult<RustVideoThumbnailInfo>('get_video_thumbnail', {
      videoPath: fullPath,
      targetTime: 0.1
    })

    if (result.isErr()) {
      logger.error('Rust 缩略图生成失败，尝试使用前端兜底方案:', result.error)
      // `get_video_thumbnail` 仅注册在桌面端；移动端命令缺失会命中 not found，统一走前端兜底
      if (String(result.error).includes('Command get_video_thumbnail not found')) {
        return await getLocalVideoThumbnail(file)
      }
      throw new AppException(`生成视频缩略图失败: ${result.error}`)
    }

    return await buildThumbnailResult(result.value)
  } finally {
    if (tempWritten) {
      try {
        await removeTempFile(tempPath, { baseDir })
      } catch (error) {
        logger.warn('清理视频临时文件失败:', error)
      }
    }
  }
}

// 路径型视频直接调用 Rust 读取本地文件，避免把大视频整块读入内存
const generateVideoThumbnailFromPathInner = async (videoPath: string): Promise<VideoThumbnailResult> => {
  if (!isDesktop()) {
    throw new AppException('路径型视频缩略图仅支持桌面端')
  }

  const result = await invokeWithResult<RustVideoThumbnailInfo>('get_video_thumbnail', {
    videoPath,
    targetTime: 0.1
  })

  if (result.isErr()) {
    logger.error('Rust 读取路径型视频缩略图失败:', result.error)
    throw new AppException(`生成视频缩略图失败: ${result.error}`)
  }

  return await buildThumbnailResult(result.value)
}

export const generateVideoThumbnailWithMetadata = (file: File): Promise<VideoThumbnailResult> =>
  withThumbnailTimeout(generateVideoThumbnailWithMetadataInner(file))

export const generateVideoThumbnailFromPath = (videoPath: string): Promise<VideoThumbnailResult> =>
  withThumbnailTimeout(generateVideoThumbnailFromPathInner(videoPath))

export const generateVideoThumbnail = async (file: File): Promise<File> => {
  const { thumbnail } = await generateVideoThumbnailWithMetadata(file)
  return thumbnail
}
