import { extractErrorReason, isHttpStatusError, isMatrixErrcode } from '@/common/errors'
import { createLogger } from '@/utils/Logger'
import type { MatrixClient } from '../sdk'
import type { SpaceManager as SdkSpaceManager } from '../sdk-compat'
import { extractViaServers } from './spaceHelpers'

const logger = createLogger('MatrixSpaceService')

/** 加入 Space：SpaceManager 重试 + 403 拦截 + 客户端 joinRoom 回退。 */
export async function joinSpaceWithFallback(
  client: MatrixClient,
  manager: SdkSpaceManager,
  clearCache: () => void,
  spaceId: string,
  initialViaServers?: string[]
): Promise<void> {
  const viaServers =
    !initialViaServers || initialViaServers.length === 0 ? extractViaServers(spaceId) : initialViaServers

  let lastError: Error | null = null
  const maxRetries = 2

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await manager.member.joinSpace(spaceId)
      // SDK joinSpace 只清理成员缓存，不清理 query 的用户空间列表缓存；
      // 不清缓存会导致目录加入成功后空间列表仍看不到新空间。
      clearCache()
      logger.info(`[Space] 加入 Space 成功: ${spaceId} (尝试 ${attempt + 1})`)
      return
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))

      // 403 错误：需要邀请，不重试
      if (
        isHttpStatusError(err, 403) ||
        isMatrixErrcode(err, 'M_FORBIDDEN') ||
        extractErrorReason(err) === 'invite-only'
      ) {
        throw new Error('该空间仅限邀请加入，请联系空间管理员获取邀请')
      }

      // 临时性错误：重试
      if (attempt < maxRetries) {
        logger.info(`[Space] 加入 Space 失败，${attempt + 1}/${maxRetries} 重试: ${err}`)
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)))
      }
    }
  }

  // 所有重试失败，尝试回退到客户端调用
  logger.info(`[Space] SpaceManager 加入失败，回退到客户端调用: ${lastError}`)
  try {
    await client.joinRoom(spaceId, { viaServers })
    // 回退路径绕过了 SpaceManager，不会自动清缓存：手动清理，避免空间列表看不到新加入的空间
    clearCache()
    logger.info(`[Space] 加入 Space 成功（回退）: ${spaceId}`)
  } catch (fallbackErr) {
    // 400 错误：联邦连接问题
    if (isHttpStatusError(fallbackErr, 400) || extractErrorReason(fallbackErr) === 'make_join') {
      throw new Error('无法连接到远程服务器，请稍后重试或检查网络连接')
    }

    logger.error(`[Space] 加入 Space 失败: ${fallbackErr}`)
    throw fallbackErr
  }
}
