/**
 * 扩展健康断言：检测关键 SDK 扩展是否已注册到 client。
 *
 * 从 MatrixConnectionManager 拆出，避免连接管理器文件继续膨胀。
 * 检测范围由 `CRITICAL_EXTENSION_IDS` 决定——该清单从 SDK 扩展注册表
 * (`DEFAULT_CORE_EXTENSIONS`) 派生，SDK 新增扩展会自动纳入监控。
 * FriendManager 保留专用谓词与 `friend_manager_degraded` 遥测契约（O7）。
 *
 * 缺失时不 throw（与现有 MatrixFriendService 的 REST 降级策略一致），
 * 但会 warn 级日志 + 标记 degraded，不再被 info 级静默吞掉。
 */

import { reportExtensionHealth } from '@/services/matrix/extensionHealthSink'
import {
  CRITICAL_EXTENSION_IDS,
  FRIEND_EXTENSION_ID,
  isExtensionRegistered
} from '@/services/matrix/extensions/criticalExtensions'
import { isFriendManagerRegistered } from '@/services/matrix/extensions/managerExtensions'
import type { MatrixClient } from '@/services/matrix/sdk'
import { createLogger } from '@/utils/Logger'
import { track } from '@/utils/telemetry'

const logger = createLogger('MatrixConnection')

/**
 * 断言关键 SDK 扩展已注册，缺失时记录告警与遥测并上报降级状态。
 *
 * @param client 已初始化的 Matrix 客户端；为空时跳过检测
 */
export function assertCriticalExtensions(client: MatrixClient | null): void {
  if (!client) return

  const results: Record<string, 'healthy' | 'degraded'> = {}
  const degradedOthers: string[] = []

  for (const accessor of CRITICAL_EXTENSION_IDS) {
    // FriendManager 走专用谓词（含 friendManager.start 回退形态），保留 O7 遥测
    if (accessor === FRIEND_EXTENSION_ID) {
      const hasFriendManager = isFriendManagerRegistered(client)
      results[accessor] = hasFriendManager ? 'healthy' : 'degraded'
      if (!hasFriendManager) {
        logger.warn(
          '[扩展健康断言] FriendManager 扩展未注册，好友功能将降级到 REST API。' +
            '可能原因：initializeManagerExtensions 失败或 SDK 版本不兼容。'
        )
        track({
          kind: 'health',
          name: 'friend_manager_degraded',
          severity: 'warn',
          context: {
            reason: 'getFriendManager_unavailable',
            fallback: 'rest_api',
            possibleCause: 'initializeManagerExtensions_failed_or_sdk_incompatible'
          }
        })
      } else {
        logger.info('[扩展健康断言] FriendManager 扩展已注册')
      }
      continue
    }

    const registered = isExtensionRegistered(client, accessor)
    results[accessor] = registered ? 'healthy' : 'degraded'
    if (!registered) degradedOthers.push(accessor)
  }

  if (degradedOthers.length > 0) {
    // 聚合遥测：一次事件承载全部非 friend 降级，避免逐条刷屏
    logger.warn(`[扩展健康断言] ${degradedOthers.length} 个 SDK 扩展未注册：${degradedOthers.join(', ')}`)
    track({
      kind: 'health',
      name: 'extension_degraded',
      severity: 'warn',
      context: {
        count: degradedOthers.length,
        extensions: degradedOthers
      }
    })
  }

  // 通过注入的 sink 写出健康状态（Pinia 可能未初始化，如独立 WebView / 测试环境）
  reportExtensionHealth(results)
}
