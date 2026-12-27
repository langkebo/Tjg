import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  makeClientInstallation,
  makeClientInstallationList,
  makeClientInstallationRevokeResult
} from '@/services/matrix/admin/__tests__/fixtures/clientInstallations'

vi.mock('@/services/matrix/admin', () => ({
  adminClientInstallationsService: {
    listInstallations: vi.fn(),
    revokeInstallation: vi.fn()
  }
}))

import { adminClientInstallationsService } from '@/services/matrix/admin'
import { useAdminClientInstallations } from '../useAdminClientInstallations'

describe('useAdminClientInstallations', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('loadInstallations 写入列表与总数并透传归一化后的查询条件', async () => {
    vi.mocked(adminClientInstallationsService.listInstallations).mockResolvedValue(
      makeClientInstallationList({ total_count: 3 })
    )

    const state = useAdminClientInstallations()
    const ok = await state.loadInstallations({ userId: '  @alice:example.org  ', offset: 0, limit: 50 })

    expect(ok).toBe(true)
    expect(adminClientInstallationsService.listInstallations).toHaveBeenCalledWith({
      userId: '@alice:example.org',
      offset: 0,
      limit: 50
    })
    expect(state.installations.value).toHaveLength(1)
    expect(state.totalCount.value).toBe(3)
    expect(state.error.value).toBeNull()
  })

  it('loadInstallations 不传条件时沿用上一次查询条件', async () => {
    vi.mocked(adminClientInstallationsService.listInstallations).mockResolvedValue(makeClientInstallationList())

    const state = useAdminClientInstallations()
    await state.loadInstallations({ userId: '@alice:example.org', offset: 50, limit: 50 })
    await state.loadInstallations()

    expect(adminClientInstallationsService.listInstallations).toHaveBeenLastCalledWith({
      userId: '@alice:example.org',
      offset: 50,
      limit: 50
    })
  })

  it('loadInstallations 失败时清空列表并记录错误', async () => {
    vi.mocked(adminClientInstallationsService.listInstallations).mockRejectedValue(new Error('HTTP 500'))

    const state = useAdminClientInstallations()
    const ok = await state.loadInstallations()

    expect(ok).toBe(false)
    expect(state.installations.value).toEqual([])
    expect(state.totalCount.value).toBe(0)
    expect(state.error.value).toBe('HTTP 500')
  })

  it('revokeInstallation 成功后回读当前查询页', async () => {
    vi.mocked(adminClientInstallationsService.listInstallations).mockResolvedValue(
      makeClientInstallationList({
        client_installations: [makeClientInstallation({ status: 'revoked' })],
        total_count: 1
      })
    )
    vi.mocked(adminClientInstallationsService.revokeInstallation).mockResolvedValue(
      makeClientInstallationRevokeResult()
    )

    const state = useAdminClientInstallations()
    await state.loadInstallations()
    const ok = await state.revokeInstallation('inst-1')

    expect(ok).toBe(true)
    expect(adminClientInstallationsService.revokeInstallation).toHaveBeenCalledWith('inst-1')
    expect(adminClientInstallationsService.listInstallations).toHaveBeenCalledTimes(2)
    expect(state.installations.value[0].status).toBe('revoked')
    expect(state.revokingId.value).toBeNull()
  })

  it('revokeInstallation 失败时返回 false 并记录错误', async () => {
    vi.mocked(adminClientInstallationsService.revokeInstallation).mockRejectedValue(new Error('HTTP 403'))

    const state = useAdminClientInstallations()
    const ok = await state.revokeInstallation('inst-1')

    expect(ok).toBe(false)
    expect(state.error.value).toBe('HTTP 403')
    expect(state.revokingId.value).toBeNull()
  })

  it('revokeInstallation 空 ID 直接返回 false 且不请求', async () => {
    const state = useAdminClientInstallations()

    const ok = await state.revokeInstallation('   ')

    expect(ok).toBe(false)
    expect(adminClientInstallationsService.revokeInstallation).not.toHaveBeenCalled()
  })
})
