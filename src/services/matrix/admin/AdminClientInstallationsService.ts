/**
 * 客户端安装实例管理服务（Admin）
 *
 * 对应后端 `app_only` / `audit` 模式的运维入口：
 *   GET    /_synapse/admin/v1/client_installations?user_id=&limit=&offset=
 *   DELETE /_synapse/admin/v1/client_installations/{install_id}
 *
 * R1 说明：已检索 `matrix-js-sdk` 导出（`AdminManager` 各子管理器、
 * `admin/__generated__/route-table.ts`）与 `src/types/matrix-js-sdk-augmentations.d.ts`，
 * 均无 `client_installations` 端点封装，故经唯一认证适配器
 * `MatrixRequestHelper.safeGet/safeDelete` 走 SDK 认证通道，并以
 * `PREFIX_ADMIN_V1` 覆盖默认 v3 前缀，不自建 HTTP 客户端。
 */
import { createLogger } from '@/utils/Logger'
import { safeDelete, safeGet } from '../MatrixRequestHelper'
import { PREFIX_ADMIN_V1 } from '../paths/prefixes'

const logger = createLogger('AdminClientInstallations')

const DEFAULT_LIMIT = 50

/** 客户端安装实例（与后端 `client_installations` 行同形）。 */
export interface ClientInstallation {
  /** 安装实例 ID。 */
  install_id: string
  /** 所属用户 ID。 */
  user_id: string
  /** 平台标识（如 darwin / windows / linux / android / ios）。 */
  platform: string
  /** 客户端版本。 */
  app_version: string
  /** 设备公钥标识。 */
  key_id: string
  /** 验签算法。 */
  algorithm: string
  /** 状态：`active` / `revoked`。 */
  status: string
  /** 首次注册时间（RFC3339）。 */
  created_at: string
  /** 最近一次 Proof 校验时间（RFC3339），从未活跃为 null。 */
  last_seen_at: string | null
  /** 吊销时间（RFC3339），未吊销为 null。 */
  revoked_at: string | null
  /** 吊销原因。 */
  revoke_reason: string | null
}

/** 客户端安装实例分页结果。 */
export interface ClientInstallationList {
  /** 当前页安装实例。 */
  client_installations: ClientInstallation[]
  /** 符合过滤条件的总数。 */
  total_count: number
  /** 当前偏移量。 */
  offset: number
  /** 当前页大小。 */
  limit: number
}

/** 列表查询参数。 */
export interface ClientInstallationListParams {
  /** 可选用户过滤。 */
  userId?: string
  /** 每页数量（默认 50）。 */
  limit?: number
  /** 偏移量（默认 0）。 */
  offset?: number
}

/** 吊销结果。 */
export interface ClientInstallationRevokeResult {
  /** 被吊销的安装实例 ID。 */
  install_id: string
  /** 是否已吊销。 */
  revoked: boolean
}

/** 客户端安装实例列表与吊销操作。 */
export class AdminClientInstallationsService {
  /**
   * 分页查询客户端安装实例，可按用户过滤。
   *
   * @param params 查询参数（userId / limit / offset）
   * @returns 当前页安装实例与总数
   */
  async listInstallations(params: ClientInstallationListParams = {}): Promise<ClientInstallationList> {
    const query: Record<string, string> = {}
    const userId = params.userId?.trim()
    if (userId) query.user_id = userId
    if (params.limit !== undefined) query.limit = String(params.limit)
    if (params.offset !== undefined) query.offset = String(params.offset)

    try {
      const result = await safeGet<Partial<ClientInstallationList>>('/client_installations', query, {
        prefix: PREFIX_ADMIN_V1
      })
      const installations = Array.isArray(result?.client_installations) ? result.client_installations : []
      return {
        client_installations: installations,
        total_count: typeof result?.total_count === 'number' ? result.total_count : installations.length,
        offset: typeof result?.offset === 'number' ? result.offset : (params.offset ?? 0),
        limit: typeof result?.limit === 'number' ? result.limit : (params.limit ?? DEFAULT_LIMIT)
      }
    } catch (err) {
      logger.error(`[AdminClientInstallations] listInstallations 失败: ${err}`)
      throw err
    }
  }

  /**
   * 吊销指定安装实例（记录保留，状态置为 revoked）。
   *
   * @param installId 安装实例 ID
   * @returns 吊销结果
   */
  async revokeInstallation(installId: string): Promise<ClientInstallationRevokeResult> {
    try {
      return await safeDelete<ClientInstallationRevokeResult>(
        `/client_installations/${encodeURIComponent(installId)}`,
        undefined,
        { prefix: PREFIX_ADMIN_V1 }
      )
    } catch (err) {
      logger.error(`[AdminClientInstallations] revokeInstallation 失败: ${err}`)
      throw err
    }
  }
}

export const adminClientInstallationsService = new AdminClientInstallationsService()
