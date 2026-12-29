import { beforeEach, describe, expect, it, vi } from 'vitest'

const ensureSessionReady = vi.hoisted(() => vi.fn(async () => 'ready'))
vi.mock('@/composables/common/useWindowSessionReady', () => ({
  useWindowSessionReady: () => ({ ensureSessionReady })
}))

const checkQuota = vi.hoisted(() => vi.fn())
const getQuotaStats = vi.hoisted(() => vi.fn())
const getQuotaAlerts = vi.hoisted(() => vi.fn())
vi.mock('@/services/matrix/media/MatrixMediaService', () => ({
  matrixMediaService: { checkQuota, getQuotaStats, getQuotaAlerts }
}))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import { useServerQuota } from '../useServerQuota'

const readyUsage = { used: 1024, limit: 10240, remaining: 9216, unlimited: false }

describe('useServerQuota · 冷启动配额加载', () => {
  beforeEach(() => {
    ensureSessionReady.mockReset()
    checkQuota.mockReset()
    getQuotaStats.mockReset()
    getQuotaAlerts.mockReset()
  })

  it('先等待会话就绪再请求配额，成功后进入 available', async () => {
    ensureSessionReady.mockResolvedValueOnce('ready')
    checkQuota.mockResolvedValueOnce(readyUsage)
    getQuotaStats.mockResolvedValueOnce({ ok: true, stats: { mediaCount: 5 } })
    getQuotaAlerts.mockResolvedValueOnce({ ok: true, alerts: [] })

    const quota = useServerQuota()
    await quota.load()

    expect(ensureSessionReady).toHaveBeenCalledTimes(1)
    expect(checkQuota).toHaveBeenCalledTimes(1)
    expect(quota.state.value).toBe('available')
    expect(quota.mediaCount.value).toBe(5)
  })

  it('会话未就绪时不发配额请求，停在 unavailable 等待重试', async () => {
    ensureSessionReady.mockResolvedValueOnce('error')

    const quota = useServerQuota()
    await quota.load()

    expect(checkQuota).not.toHaveBeenCalled()
    expect(quota.state.value).toBe('unavailable')
  })
})
