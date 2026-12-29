import { createLogger } from '@/utils/Logger'
import type { MatrixClient } from '../sdk'
import type { SpaceChild as SdkSpaceChild, SpaceManager as SdkSpaceManager } from '../sdk-compat'

const logger = createLogger('MatrixSpaceService')

async function hasSpaceChildState(client: MatrixClient, spaceId: string, roomId: string): Promise<boolean> {
  try {
    const state = await client.getStateEvent(spaceId, 'm.space.child', roomId)
    return Boolean(state) && Object.keys(state).length > 0
  } catch {
    return false
  }
}

/** 移除子房间：优先 SpaceManager，失败回退标准状态事件。 */
export async function removeSpaceChild(
  client: MatrixClient,
  manager: SdkSpaceManager,
  clearCache: () => void,
  spaceId: string,
  roomId: string
): Promise<void> {
  try {
    await manager.child.removeChild(spaceId, roomId)
    clearCache()
    logger.info(`[Space] 子房间已移除: ${roomId} 从 ${spaceId}`)
  } catch (err) {
    logger.info(`[Space] SpaceManager 移除子房间失败，回退到状态事件: ${err}`)
    try {
      await client.sendStateEvent(spaceId, 'm.space.child', {}, roomId)
      clearCache()
      logger.info(`[Space] 子房间已移除（回退）: ${roomId} 从 ${spaceId}`)
    } catch (fallbackErr) {
      logger.error(`[Space] 移除子房间失败: ${fallbackErr}`)
      throw fallbackErr
    }
  }
}

/** 添加子房间：优先 SpaceManager，未写入服务端状态或失败时回退标准状态事件。 */
export async function addSpaceChild(
  client: MatrixClient,
  manager: SdkSpaceManager,
  clearCache: () => void,
  spaceId: string,
  roomId: string,
  options?: { via?: string[]; suggested?: boolean; order?: string }
): Promise<void> {
  const via = options?.via || []
  const suggested = options?.suggested || false
  const order = options?.order
  const content = { via, suggested, ...(order === undefined ? {} : { order }) }
  try {
    await manager.child.addChild(spaceId, {
      room_id: roomId,
      via_servers: via,
      suggested,
      ...(order === undefined ? {} : { order })
    })
    // manager 走 vendor 端点，后端可能返回 200 却未写入 m.space.child，
    // 因此以服务端 state 校验为准，缺失时回退到标准状态写入。
    if (await hasSpaceChildState(client, spaceId, roomId)) {
      clearCache()
      logger.info(`[Space] 子房间已添加: ${roomId} 到 ${spaceId}`)
      return
    }
    logger.info(`[Space] SpaceManager 添加子房间未写入服务端状态，回退到状态事件: ${roomId} 到 ${spaceId}`)
  } catch (err) {
    logger.info(`[Space] SpaceManager 添加子房间失败，回退到状态事件: ${err}`)
  }
  try {
    await client.sendStateEvent(spaceId, 'm.space.child', content, roomId)
    clearCache()
    logger.info(`[Space] 子房间已添加（回退）: ${roomId} 到 ${spaceId}`)
  } catch (fallbackErr) {
    logger.error(`[Space] 添加子房间失败: ${fallbackErr}`)
    throw fallbackErr
  }
}

/** 切换子房间 suggested 标记，保留既有 via / order。 */
export async function setSpaceChildSuggested(
  client: MatrixClient,
  manager: SdkSpaceManager,
  clearCache: () => void,
  getChildren: (spaceId: string) => Promise<SdkSpaceChild[]>,
  spaceId: string,
  roomId: string,
  suggested: boolean
): Promise<void> {
  const child = (await getChildren(spaceId)).find((c) => c.room_id === roomId)
  await addSpaceChild(client, manager, clearCache, spaceId, roomId, {
    via: child?.via_servers ?? [],
    suggested,
    ...(child?.order === undefined ? {} : { order: child.order })
  })
}
