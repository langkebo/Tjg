import { invoke } from '@tauri-apps/api/core'
import { useMitt } from '@/composables/common/useMitt'
import { MittEnum } from '@/enums'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { createLogger } from '@/utils/Logger'
import { isClientProofEnabled } from './clientProofMode'
import {
  type ClientDeviceIdentityHealth,
  type ClientDeviceIdentityView,
  type ClientKeyBacking,
  ClientProofError
} from './clientProofTypes'

const logger = createLogger('ClientProofIdentityHealth')
const IDENTITY_HEALTH_STORAGE_KEY = 'tjg.client-proof.device-identity-health:v1'

/** 契约 §7 可选请求头：登录/刷新上报设备密钥 backing（hardware/software/unknown）。 */
export const CLIENT_PROOF_KEY_BACKING_HEADER = 'X-Tjg-Key-Backing'

let cachedDeviceIdentityHealth: ClientDeviceIdentityHealth | null = null
let deviceIdentityHealthLoaded = false
let identityHealthReportInFlight: Promise<ClientDeviceIdentityView | null> | null = null
let degradedNoticeEmitted = false

/** 读取当前安装实例的公开设备身份（不含私钥材料）。 */
export async function getClientDeviceIdentity(): Promise<ClientDeviceIdentityView> {
  try {
    return await invoke<ClientDeviceIdentityView>('get_client_device_identity')
  } catch (error) {
    throw new ClientProofError('client device identity unavailable', 'identity_unavailable', { cause: error })
  }
}

function normalizeKeyBacking(backing: ClientDeviceIdentityView['backing']): ClientKeyBacking {
  return backing === 'hardware' || backing === 'software' ? backing : 'unknown'
}

function readPersistedIdentityHealth(): ClientDeviceIdentityHealth | null {
  try {
    const storage = globalThis.localStorage
    if (!storage) return null
    const raw = storage.getItem(IDENTITY_HEALTH_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ClientDeviceIdentityHealth>
    if (parsed.backing !== 'hardware' && parsed.backing !== 'software' && parsed.backing !== 'unknown') {
      return null
    }
    return {
      backing: parsed.backing,
      degraded: Boolean(parsed.degraded),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
    }
  } catch {
    return null
  }
}

function persistIdentityHealth(health: ClientDeviceIdentityHealth): void {
  cachedDeviceIdentityHealth = health
  deviceIdentityHealthLoaded = true
  try {
    globalThis.localStorage?.setItem(IDENTITY_HEALTH_STORAGE_KEY, JSON.stringify(health))
  } catch {
    // 存储不可用（隐私模式/配额）时仍保留内存态
  }
}

/** 读取最近一次持久化的设备密钥 backing/降级状态（供诊断与登录前提示）。 */
export function getClientDeviceIdentityHealth(): ClientDeviceIdentityHealth | null {
  if (!deviceIdentityHealthLoaded) {
    deviceIdentityHealthLoaded = true
    cachedDeviceIdentityHealth = readPersistedIdentityHealth()
  }
  return cachedDeviceIdentityHealth
}

function recordClientDeviceIdentityHealth(identity: ClientDeviceIdentityView): ClientDeviceIdentityHealth {
  const backing = normalizeKeyBacking(identity.backing)
  const degraded = Boolean(identity.degraded) || backing === 'software'
  const health: ClientDeviceIdentityHealth = { backing, degraded, updatedAt: Date.now() }
  persistIdentityHealth(health)
  if (!degraded) {
    degradedNoticeEmitted = false
    return health
  }
  logger.warn(`客户端设备密钥处于软件回退模式（backing=${backing}, degraded=${String(degraded)}），未受硬件密钥保护`)
  if (!degradedNoticeEmitted) {
    degradedNoticeEmitted = true
    useMitt.emit(MittEnum.CLIENT_KEY_DEGRADED, { backing, degraded })
  }
  return health
}

/**
 * 检查、持久化并上报设备密钥 backing 状态：软件回退（无硬件密钥保护）时持久化
 * `backing/degraded`、记录告警并广播用户可见提示；后续登录/refresh 请求会携带
 * `X-Tjg-Key-Backing` 供服务端指标/审计日志留痕（F-07 / 契约 §7）。
 */
export async function reportClientDeviceIdentityHealth(options?: {
  force?: boolean
}): Promise<ClientDeviceIdentityView | null> {
  if (!isClientProofEnabled() || !hasTauriRuntime()) return null
  if (identityHealthReportInFlight && !options?.force) return identityHealthReportInFlight
  const report = (async () => {
    try {
      const identity = await getClientDeviceIdentity()
      recordClientDeviceIdentityHealth(identity)
      return identity
    } catch (error) {
      logger.debug(`读取客户端设备身份健康状态失败: ${String(error)}`)
      return null
    }
  })()
  identityHealthReportInFlight = report
  return report
}

/**
 * 重置本机客户端设备身份：清除安全存储中的旧私钥并生成新的 install_id/key_id/keypair。
 * 仅在服务端返回 M_CLIENT_REVOKED 时调用，用于解除被吊销设备身份的登录死锁。
 */
export async function resetClientDeviceIdentity(): Promise<ClientDeviceIdentityView> {
  try {
    const identity = await invoke<ClientDeviceIdentityView>('reset_client_device_identity')
    identityHealthReportInFlight = null
    recordClientDeviceIdentityHealth(identity)
    return identity
  } catch (error) {
    throw new ClientProofError('client device identity reset failed', 'identity_unavailable', { cause: error })
  }
}

/** 测试用：重置设备身份健康状态。 */
export function __resetClientProofIdentityHealthForTests(): void {
  cachedDeviceIdentityHealth = null
  deviceIdentityHealthLoaded = false
  identityHealthReportInFlight = null
  degradedNoticeEmitted = false
}
