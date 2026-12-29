import { createLogger } from '@/utils/Logger'
import { matrixClientService } from '../MatrixClientService'

const logger = createLogger('MatrixThread')

/**
 * 冷启动 / 深链进入线程页时，客户端、私有 manager 扩展与目标房间可能尚未就绪。
 * 同时等待 manager 扩展与房间进入本地缓存，避免首屏误判为 0 回复 / 根消息缺失。
 */
export async function waitForThreadingReady(roomId?: string, timeoutMs = 10000): Promise<void> {
  try {
    const client = await matrixClientService.waitForClientReady({ timeoutMs })
    const deadline = Date.now() + timeoutMs
    const roomDeadline = Math.min(deadline, Date.now() + 3000)
    while (Date.now() < deadline) {
      await client.whenManagerExtensionsReady()
      const getThreadingManager = (client as { getThreadingManager?: () => { getRoomThread?: unknown } | null })
        .getThreadingManager
      const extensionsReady =
        typeof getThreadingManager === 'function' &&
        typeof getThreadingManager.call(client)?.getRoomThread === 'function'
      const roomSettled = !roomId || !!client.getRoom(roomId) || Date.now() >= roomDeadline
      if (extensionsReady && roomSettled) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  } catch (err) {
    logger.warn(`[MatrixThread] 等待客户端就绪失败，使用现有缓存: ${err}`)
  }
}
