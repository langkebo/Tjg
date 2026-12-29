import { matrixClientService } from '../MatrixClientService'

/**
 * 解析当前账号 uid，用作 DND 镜像的归属。
 *
 * 客户端未就绪 / 尚未登录时返回 null：此时不写无主镜像，也不做换号判定
 * （没有身份就没有隔离维度），读取退回设备本地默认值。
 */
export function resolveNotificationMirrorUserId(): string | null {
  try {
    const client = matrixClientService.getClient() as { getUserId?: () => string | null } | null
    return client?.getUserId?.() ?? null
  } catch {
    return null
  }
}
