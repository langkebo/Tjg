import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  makeClientInstallationList,
  makeClientInstallationRevokeResult
} from '@/services/matrix/admin/__tests__/fixtures/clientInstallations'
import { AdminClientInstallationsService } from '../AdminClientInstallationsService'

const { safeGetMock, safeDeleteMock } = vi.hoisted(() => ({
  safeGetMock: vi.fn(),
  safeDeleteMock: vi.fn()
}))

vi.mock('../../MatrixRequestHelper', () => ({
  safeGet: safeGetMock,
  safeDelete: safeDeleteMock
}))

vi.mock('@tauri-apps/plugin-log', () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn()
}))

const service = new AdminClientInstallationsService()

describe('AdminClientInstallationsService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('listInstallations 归一化过滤参数并带 admin 前缀请求', async () => {
    const page = makeClientInstallationList()
    safeGetMock.mockResolvedValueOnce(page)

    const result = await service.listInstallations({
      userId: '  @alice:example.org  ',
      limit: 20,
      offset: 40
    })

    expect(safeGetMock).toHaveBeenCalledWith(
      '/client_installations',
      { user_id: '@alice:example.org', limit: '20', offset: '40' },
      { prefix: '/_synapse/admin/v1' }
    )
    expect(result).toEqual(page)
  })

  it('listInstallations 默认不发送空过滤参数', async () => {
    const page = makeClientInstallationList({ client_installations: [], total_count: 0 })
    safeGetMock.mockResolvedValueOnce(page)

    const result = await service.listInstallations()

    expect(safeGetMock).toHaveBeenCalledWith('/client_installations', {}, { prefix: '/_synapse/admin/v1' })
    expect(result).toEqual(page)
  })

  it('listInstallations 响应缺字段时降级为空分页', async () => {
    safeGetMock.mockResolvedValueOnce(undefined)

    const result = await service.listInstallations({ limit: 20, offset: 10 })

    expect(result).toEqual({ client_installations: [], total_count: 0, offset: 10, limit: 20 })
  })

  it('listInstallations 失败时记录日志并重新抛出', async () => {
    safeGetMock.mockRejectedValueOnce(new Error('HTTP 403'))

    await expect(service.listInstallations()).rejects.toThrow('HTTP 403')
  })

  it('revokeInstallation 对安装 ID 做 URL 编码并带 admin 前缀请求', async () => {
    const response = makeClientInstallationRevokeResult({ install_id: 'inst/1' })
    safeDeleteMock.mockResolvedValueOnce(response)

    const result = await service.revokeInstallation('inst/1')

    expect(safeDeleteMock).toHaveBeenCalledWith('/client_installations/inst%2F1', undefined, {
      prefix: '/_synapse/admin/v1'
    })
    expect(result).toEqual(response)
  })

  it('revokeInstallation 失败时记录日志并重新抛出', async () => {
    safeDeleteMock.mockRejectedValueOnce(new Error('HTTP 404'))

    await expect(service.revokeInstallation('inst-1')).rejects.toThrow('HTTP 404')
  })
})
