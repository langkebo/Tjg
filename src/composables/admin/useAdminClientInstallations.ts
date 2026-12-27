import { type Ref, ref } from 'vue'
import { adminClientInstallationsService } from '@/services/matrix/admin'
import type { ClientInstallation } from '@/services/matrix/admin/AdminClientInstallationsService'

const DEFAULT_PAGE_SIZE = 50

/** 客户端安装列表查询条件。 */
export interface ClientInstallationsQuery {
  /** 可选用户过滤。 */
  userId?: string
  /** 偏移量。 */
  offset?: number
  /** 每页数量。 */
  limit?: number
}

/** `useAdminClientInstallations` 返回值。 */
export interface UseAdminClientInstallationsResult {
  /** 当前页安装实例。 */
  installations: Ref<ClientInstallation[]>
  /** 符合过滤条件的总数。 */
  totalCount: Ref<number>
  /** 列表加载态。 */
  loading: Ref<boolean>
  /** 正在吊销的安装实例 ID。 */
  revokingId: Ref<string | null>
  /** 最近一次错误消息。 */
  error: Ref<string | null>
  /** 加载安装列表；不传条件时沿用上一次查询条件。 */
  loadInstallations: (query?: ClientInstallationsQuery) => Promise<boolean>
  /** 吊销安装实例并在成功后回读当前查询页。 */
  revokeInstallation: (installId: string) => Promise<boolean>
}

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 客户端安装实例管理 composable。
 *
 * 列表按后端 `limit/offset` 分页；吊销成功后自动按上一次查询条件回读，
 * 页面只负责渲染与提示。
 */
export function useAdminClientInstallations(): UseAdminClientInstallationsResult {
  const installations = ref<ClientInstallation[]>([])
  const totalCount = ref(0)
  const loading = ref(false)
  const revokingId = ref<string | null>(null)
  const error = ref<string | null>(null)
  let lastQuery: { userId?: string; offset: number; limit: number } = {
    offset: 0,
    limit: DEFAULT_PAGE_SIZE
  }

  async function loadInstallations(query?: ClientInstallationsQuery): Promise<boolean> {
    const userId = (query?.userId ?? lastQuery.userId)?.trim()
    const nextQuery: { userId?: string; offset: number; limit: number } = {
      ...(userId ? { userId } : {}),
      offset: query?.offset ?? lastQuery.offset,
      limit: query?.limit ?? lastQuery.limit
    }
    lastQuery = nextQuery
    loading.value = true
    error.value = null
    try {
      const result = await adminClientInstallationsService.listInstallations(nextQuery)
      installations.value = result.client_installations
      totalCount.value = result.total_count
      return true
    } catch (err) {
      installations.value = []
      totalCount.value = 0
      error.value = toMessage(err)
      return false
    } finally {
      loading.value = false
    }
  }

  async function revokeInstallation(installId: string): Promise<boolean> {
    const normalized = installId.trim()
    if (!normalized) return false
    revokingId.value = normalized
    error.value = null
    try {
      await adminClientInstallationsService.revokeInstallation(normalized)
      await loadInstallations()
      return true
    } catch (err) {
      error.value = toMessage(err)
      return false
    } finally {
      revokingId.value = null
    }
  }

  return {
    installations,
    totalCount,
    loading,
    revokingId,
    error,
    loadInstallations,
    revokeInstallation
  }
}
