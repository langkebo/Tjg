/**
 * keyBackupSetupHelpers — CryptoKeyBackupAdapter 密钥备份设置流程的辅助函数。
 *
 * SSSS 创建统一委托 SDK `bootstrapSecretStorage`（`waitForAccountDataEcho:false`），
 * 不再通过 REST 平行上传密钥描述；包含超时保护、服务端回查与本地缓存回种。
 */
import type { MatrixClient } from '@/services/matrix/sdk'
import { AccountDataEchoTimeoutError, MatrixEvent, type SetAccountDataOptions } from '@/services/matrix/sdk'
import type { CryptoApi, GeneratedSecretStorageKey, MatrixAuthData } from '@/types/matrix-extensions'
import { safeGet } from '../MatrixRequestHelper'

/** 备份关键路径等待 account data 回显的上限（毫秒），超时后回查服务端状态判定成败 */
export const KEY_BACKUP_RESET_ECHO_TIMEOUT_MS = 10_000
export const KEY_BACKUP_RESET_ACCOUNT_DATA_OPTIONS: SetAccountDataOptions = {
  echoTimeoutMs: KEY_BACKUP_RESET_ECHO_TIMEOUT_MS
}

/** 读取服务端当前 key backup 版本号；失败返回 null，不打断主流程 */
export async function readBackupVersion(crypto: CryptoApi, log: (msg: string) => void): Promise<string | null> {
  try {
    const info = await withTimeout(crypto.getKeyBackupInfo(), 5_000, 'getKeyBackupInfo 超时 (5s)')
    return info?.version ?? null
  } catch (err) {
    log(`阶段 C: 读取备份版本失败 — ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/** 判断是否为需要用户交互认证（UIA）的错误；此类错误必须原样上抛，供 UI 收集密码后重试。 */
function isUiaError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'UIAError')
}

/**
 * 调用 resetKeyBackup 并用短超时 + 服务端回查兜底，避免等待 sync 回显时无限挂起。
 */
export async function resetKeyBackupWithEchoGuard(
  crypto: CryptoApi,
  authData: MatrixAuthData | undefined,
  log: (msg: string) => void,
  stage: string
): Promise<void> {
  const versionBefore = await readBackupVersion(crypto, log)
  try {
    await withTimeout(
      crypto.resetKeyBackup(authData, KEY_BACKUP_RESET_ACCOUNT_DATA_OPTIONS),
      20_000,
      'resetKeyBackup 超时 (20s)'
    )
  } catch (err) {
    // 存在旧备份版本时服务端要求 UIA：不能包装成普通 Error，否则会丢失 data.session 与 UIAError 身份
    if (isUiaError(err)) {
      throw err
    }
    const versionAfter = await readBackupVersion(crypto, log)
    if (versionAfter && versionAfter !== versionBefore) {
      log(`${stage} 超时或回显丢失但服务端已出现备份版本 ${versionAfter}，视为成功`)
      return
    }
    const reason =
      err instanceof AccountDataEchoTimeoutError
        ? `未收到同步回显（超时 ${KEY_BACKUP_RESET_ECHO_TIMEOUT_MS}ms），请重试`
        : err instanceof Error
          ? err.message
          : String(err)
    throw new Error(`密钥备份版本创建失败：${reason}（当前备份版本=${versionAfter ?? '无'}）`)
  }
}

/** 密钥备份设置入参：字符串等价于 recoveryKey；对象形式带 password / authData / generatedKey。 */
export type KeyBackupSetupInput =
  | string
  | {
      recoveryKey?: string
      password?: string
      authData?: MatrixAuthData
      generatedKey?: GeneratedSecretStorageKey | null
    }

/** 读取服务端当前默认 SSSS keyId（失败返回 null，不抛错） */
async function readServerDefaultKeyId(client: MatrixClient): Promise<string | null> {
  const userId = client.getUserId?.()
  if (userId) {
    try {
      const content = await safeGet<{ key?: string } | null>(
        `/user/${encodeURIComponent(userId)}/account_data/m.secret_storage.default_key`
      )
      if (content?.key) return content.key
    } catch {
      // 读取失败时退回 SDK 本地兼容读取
    }
  }
  const pending = client.getAccountDataFromServer?.('m.secret_storage.default_key')
  if (!pending) return null
  const defaultKey = await pending.catch(() => null)
  return (defaultKey as { key?: string } | null)?.key ?? null
}

/** 轮询服务端 m.secret_storage.default_key，直到出现或超时 */
async function waitForServerDefaultKeyId(client: MatrixClient, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const keyId = await readServerDefaultKeyId(client)
    if (keyId) return keyId
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return readServerDefaultKeyId(client)
}

/** 本地 store 需要支持的 account data 缓存回种接口 */
type AccountDataCacheClient = MatrixClient & {
  store?: { storeAccountDataEvents?: (events: MatrixEvent[]) => void }
}

/**
 * 回查服务端 SSSS 密钥描述并确保 SDK 本地 account data 缓存已同步。
 *
 * `waitForAccountDataEcho:false` 时 SDK 不等待 /sync 回显，本地缓存可能仍是旧值；
 * 这里以服务端为准校验并回种 `m.secret_storage.key.<keyId>` 与 default_key。
 */
async function verifyAndSeedSecretStorageFromServer(client: MatrixClient, log: (msg: string) => void): Promise<void> {
  const userId = client.getUserId?.()
  if (!userId) throw new Error('SSSS 密钥未能确认落到服务端: 缺少 userId')
  const keyId = await waitForServerDefaultKeyId(client, 10_000)
  if (!keyId) throw new Error('SSSS 密钥未能确认落到服务端: 服务端无 m.secret_storage.default_key')

  const eventType = `m.secret_storage.key.${keyId}`
  const readServerKeyInfo = async (): Promise<Record<string, unknown> | null> => {
    try {
      const content = await safeGet<Record<string, unknown> | null>(
        `/user/${encodeURIComponent(userId)}/account_data/${eventType}`
      )
      if (content) return content
    } catch {
      // 读取失败时退回 SDK 兼容读取
    }
    const pending = client.getAccountDataFromServer?.(eventType)
    if (!pending) return null
    return ((await pending.catch(() => null)) as Record<string, unknown> | null) ?? null
  }
  let keyInfo: Record<string, unknown> | null = null
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    keyInfo = await readServerKeyInfo()
    if (keyInfo) break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  if (!keyInfo) throw new Error('SSSS 密钥未能确认落到服务端: 服务端无密钥描述')

  const store = (client as AccountDataCacheClient).store
  if (typeof store?.storeAccountDataEvents === 'function') {
    store.storeAccountDataEvents([
      new MatrixEvent({ type: eventType, content: { ...keyInfo } }),
      new MatrixEvent({ type: 'm.secret_storage.default_key', content: { key: keyId } })
    ])
  }
  log(`阶段 A: 已确认服务端 SSSS 密钥 (keyId=${keyId}) 并回种本地 account data 缓存`)
}

/**
 * 通过 SDK `bootstrapSecretStorage` 创建并上传新的 SSSS 密钥。
 *
 * - `setupNewSecretStorage:true` + `createSecretStorageKey` 复用调用方生成的密钥（含 passphrase 元数据）
 * - `waitForAccountDataEcho:false` 避免 /sync 停止时挂起；是否落盘由服务端回查确认
 * - 超时/失败不等于成功：必须回查到服务端 default_key 与密钥描述才算通过
 */
export async function bootstrapSecretStorageWithGeneratedKey(
  crypto: CryptoApi,
  client: MatrixClient,
  generatedKey: GeneratedSecretStorageKey,
  log: (msg: string) => void
): Promise<void> {
  try {
    await withTimeout(
      crypto.bootstrapSecretStorage({
        setupNewSecretStorage: true,
        setupNewKeyBackup: false,
        waitForAccountDataEcho: false,
        accountDataEchoTimeoutMs: KEY_BACKUP_RESET_ECHO_TIMEOUT_MS,
        createSecretStorageKey: async () => generatedKey
      }),
      45_000,
      'bootstrapSecretStorage(SSSS) 超时 (45s)'
    )
    log('阶段 A: SDK bootstrapSecretStorage 已写入 SSSS（不等待 sync 回显）')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const defaultKeyId = await readServerDefaultKeyId(client)
    if (!defaultKeyId) {
      throw new Error(`SSSS 密钥未能确认落到服务端: ${msg}`)
    }
    log(`阶段 A: bootstrapSecretStorage 未正常结束（${msg}），但 default_key 已在服务端 (${defaultKeyId})`)
  }
  await verifyAndSeedSecretStorageFromServer(client, log)
}

/**
 * 带超时的 Promise 竞争。
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 确保备份解密密钥已写入 SSSS（`m.megolm_backup.v1`）。
 */
export async function ensureBackupKeyStoredInSecretStorage(
  crypto: CryptoApi,
  client: MatrixClient,
  log: (msg: string) => void
): Promise<void> {
  const isBackupKeyStored = async (): Promise<boolean> => {
    const userId = client.getUserId?.()
    if (userId) {
      try {
        const content = await safeGet<unknown>(`/user/${encodeURIComponent(userId)}/account_data/m.megolm_backup.v1`)
        if (content) return true
      } catch {
        // 404 / 未落盘时继续走下方兼容读取
      }
    }
    const pending = client.getAccountDataFromServer?.('m.megolm_backup.v1')
    if (!pending) return false
    const content = await pending.catch(() => null)
    return Boolean(content)
  }

  if (await isBackupKeyStored()) return
  if (typeof crypto.bootstrapSecretStorage !== 'function') {
    throw new Error('无法将备份解密密钥写入安全备份存储：bootstrapSecretStorage 不可用')
  }

  try {
    await withTimeout(
      crypto.bootstrapSecretStorage({
        setupNewSecretStorage: false,
        setupNewKeyBackup: false,
        waitForAccountDataEcho: false
      }),
      20_000,
      'bootstrapSecretStorage(保存备份密钥) 超时 (20s)'
    )
  } catch (err) {
    if (isUiaError(err)) {
      throw err
    }
    if (await isBackupKeyStored()) {
      log('阶段 D: 备份解密密钥已写入 SSSS (m.megolm_backup.v1)')
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`备份解密密钥未能写入安全备份存储: ${msg}`)
  }

  const storedDeadline = Date.now() + 10_000
  while (Date.now() < storedDeadline) {
    if (await isBackupKeyStored()) {
      log('阶段 D: 备份解密密钥已写入 SSSS (m.megolm_backup.v1)')
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error('备份解密密钥未能写入安全备份存储: 服务端无 m.megolm_backup.v1')
}
