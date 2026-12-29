import type { UploadSceneEnum } from '@/enums'
import { renderWorker } from '@/services/renderWorker'
import { useUserStore } from '@/stores/domains/user/user'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('Upload')

/** 计算文件的 MD5 哈希值（失败时回退时间戳，不阻断上传） */
export async function calculateFileHash(file: File): Promise<string> {
  const startTime = performance.now()
  try {
    logger.debug('开始计算MD5哈希值，文件大小:', file.size, 'bytes')
    const arrayBuffer = await file.arrayBuffer()

    const result = await renderWorker.executeWithTransfer<{ buffer: ArrayBuffer }, { hash: string }>(
      'calculate-hash',
      { buffer: arrayBuffer },
      [arrayBuffer]
    )

    const endTime = performance.now()
    const duration = (endTime - startTime).toFixed(2)
    logger.debug(`MD5计算完成，耗时: ${duration}ms，哈希值: ${result.hash}`)
    return result.hash
  } catch (error) {
    const endTime = performance.now()
    const duration = (endTime - startTime).toFixed(2)
    logger.error(`计算文件哈希值失败，耗时: ${duration}ms:`, error)
    return Date.now().toString()
  }
}

/** 生成上传对象 key：去重模式下用文件哈希，否则用时间戳 + 文件名 */
export async function generateUploadHashKey(
  options: { scene: UploadSceneEnum; enableDeduplication: boolean },
  fileObj: File,
  fileName: string
): Promise<string> {
  const userStore = useUserStore()
  if (options.enableDeduplication) {
    const fileHash = await calculateFileHash(fileObj)
    const fileSuffix = fileName.split('.').pop() || ''
    const account = userStore.userInfo?.account ?? userStore.userInfo?.uid ?? 'anonymous'
    logger.debug('使用文件去重模式，文件哈希:', fileHash)
    return `${options.scene}/${account}/${fileHash}.${fileSuffix}`
  }
  return `${options.scene}/${Date.now()}_${fileName}`
}
