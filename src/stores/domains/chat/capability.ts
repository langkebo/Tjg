import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { StoresEnum } from '@/enums'
import { resolveCapabilityTtlMs } from '@/services/matrix/capabilityTtl'
import type { ExtensionHealthStatus } from '@/services/matrix/extensionHealthSink'
import type { MatrixCapabilities } from '@/types/message'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('CapabilityStore')

// 扩展健康状态的类型定义放在 service 层（extensionHealthSink），
// 服务负责上报、store 负责保存，避免两处各写一份联合类型。

/** 能力快照加载状态机：`stale` 表示快照已超 TTL，能力判定仍可沿用最近一次成功快照 */
export type CapabilityLoadStatus = 'idle' | 'loading' | 'ready' | 'error' | 'stale'

export const useCapabilityStore = defineStore(StoresEnum.CAPABILITY, () => {
  const unstableFeatures = ref<Record<string, boolean>>({})
  const capabilities = ref<Record<string, unknown>>({})
  const clientConfig = ref<Record<string, unknown>>({})
  const isLoaded = ref(false)
  const status = ref<CapabilityLoadStatus>('idle')
  const lastLoadedAt = ref<number | null>(null)

  // 扩展健康状态：由 assertCriticalExtensions 在 client 创建后写入。
  // 与服务端 capabilities 分离——服务端能力表示"服务端支持"，
  // extensionHealth 表示"客户端 SDK 扩展已注册"。两者都为 true 才表示功能完全可用。
  const extensionHealth = ref<Record<string, ExtensionHealthStatus>>({})

  let staleTimer: ReturnType<typeof setTimeout> | null = null

  function clearStaleTimer() {
    if (staleTimer !== null) {
      clearTimeout(staleTimer)
      staleTimer = null
    }
  }

  /** 快照 TTL 到期后把 ready 翻成 stale，提示消费方按需刷新 */
  function scheduleStaleTimer() {
    clearStaleTimer()
    staleTimer = setTimeout(() => {
      staleTimer = null
      if (status.value === 'ready') status.value = 'stale'
    }, resolveCapabilityTtlMs())
  }

  /** 快照仍在 TTL 内（最近一次成功加载未过期） */
  function isSnapshotFresh(): boolean {
    if (status.value !== 'ready' || lastLoadedAt.value === null) return false
    return Date.now() - lastLoadedAt.value < resolveCapabilityTtlMs()
  }

  function setCapabilities(data: Partial<MatrixCapabilities>) {
    if (data.unstable_features) unstableFeatures.value = data.unstable_features
    if (data.capabilities) capabilities.value = data.capabilities
    if (data.client_config) clientConfig.value = data.client_config
    isLoaded.value = true
    status.value = 'ready'
    lastLoadedAt.value = Date.now()
    scheduleStaleTimer()
  }

  /** 探测失败：落 error 态（不写入空快照伪装 ready）；已有快照时保留最近一次成功快照 */
  function markError() {
    clearStaleTimer()
    isLoaded.value = true
    status.value = 'error'
  }

  /**
   * 刷新能力快照：`force=false` 时 TTL 内直接复用快照；
   * 请求合并由 MatrixCapabilityService 的 SingleFlight 保证。
   * 任何异常（动态 import 失败 / fetchCapabilities 抛出）都落 error 态，不滞留 loading。
   */
  async function refresh(force = false): Promise<void> {
    if (!force && isSnapshotFresh()) return
    status.value = 'loading'
    try {
      const { matrixCapabilityService } = await import('@/services/matrix/MatrixCapabilityService')
      const data = await matrixCapabilityService.fetchCapabilities()
      if (data) {
        setCapabilities(data)
        return
      }
    } catch (err) {
      logger.warn('能力快照刷新异常:', err)
    }
    markError()
  }

  /** 设置扩展健康状态（由 assertCriticalExtensions 调用） */
  function setExtensionHealth(id: string, status: ExtensionHealthStatus) {
    extensionHealth.value[id] = status
  }

  /** 批量设置扩展健康状态 */
  function setExtensionHealthBatch(statuses: Record<string, ExtensionHealthStatus>) {
    extensionHealth.value = { ...extensionHealth.value, ...statuses }
  }

  /** 重置扩展健康状态（logout / client 重建时调用） */
  function resetExtensionHealth() {
    extensionHealth.value = {}
  }

  /**
   * 重置全部能力状态（登出 / 切换 homeserver 时调用）。
   * 旧快照属于上一个账号与上一个服务端，保留会被 TTL 内的 refresh 复用为新会话判定。
   */
  function reset() {
    clearStaleTimer()
    unstableFeatures.value = {}
    capabilities.value = {}
    clientConfig.value = {}
    isLoaded.value = false
    status.value = 'idle'
    lastLoadedAt.value = null
    extensionHealth.value = {}
  }

  const isCapabilityEnabled = (value: unknown): boolean => {
    if (typeof value === 'boolean') return value
    if (value && typeof value === 'object' && 'enabled' in value) {
      return (value as { enabled?: unknown }).enabled === true
    }
    return false
  }

  const hasUnstable = (flag: string) => computed(() => unstableFeatures.value[flag] === true)

  const hasFeature = (feature: string) =>
    computed(() => {
      // 检查 capabilities 或 client_config 中的特性
      return isCapabilityEnabled(capabilities.value[feature]) || isCapabilityEnabled(clientConfig.value[feature])
    })

  /** 扩展是否健康（已注册） */
  const isExtensionHealthy = (id: string) => computed(() => extensionHealth.value[id] === 'healthy')

  /** 是否有任一关键扩展处于降级状态 */
  const hasDegradedExtension = computed(() => Object.values(extensionHealth.value).some((s) => s === 'degraded'))

  return {
    unstableFeatures,
    capabilities,
    clientConfig,
    isLoaded,
    status,
    lastLoadedAt,
    extensionHealth,
    hasDegradedExtension,
    setCapabilities,
    markError,
    refresh,
    setExtensionHealth,
    setExtensionHealthBatch,
    resetExtensionHealth,
    reset,
    hasUnstable,
    hasFeature,
    isExtensionHealthy
  }
})
