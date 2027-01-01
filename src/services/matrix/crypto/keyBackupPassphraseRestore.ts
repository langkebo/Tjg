/**
 * keyBackupPassphraseRestore — 通过 4S（SSSS）安全短语恢复密钥备份。
 *
 * TJG 新建的备份 `auth_data` 不含 `private_key_salt/iterations`，SDK 的
 * `restoreKeyBackupWithPassphrase` 必然失败。这里改走 SSSS：
 * 读取默认密钥的 `passphrase` 参数 → PBKDF2-HMAC-SHA512 本地派生 → `checkKey`
 * 校验 iv/mac（短语错误立即报错）→ 存入内存保险箱 → 由 SDK 解出备份密钥并恢复。
 */

import { deriveRecoveryKeyFromPassphrase, type MatrixClient } from '@/services/matrix/sdk'
import type { CryptoApi } from '@/types/matrix-extensions'
import { safeGet } from '../MatrixRequestHelper'
import { storeSecretStorageKey } from '../secretStorageKeyVault'

interface PassphraseStorageKeyInfo {
  passphrase?: {
    algorithm?: string
    salt?: string
    iterations?: number
    bits?: number
  }
}

/**
 * 派生并校验 4S 安全短语，写入内存保险箱后由 SDK 恢复密钥备份。
 *
 * @returns SDK `restoreKeyBackup` 的导入统计
 */
export async function restoreKeyBackupWithSecretStoragePassphrase(
  crypto: CryptoApi,
  client: MatrixClient,
  passphrase: string
): Promise<{ imported: number; total: number }> {
  if (!passphrase) {
    throw new Error('请输入安全短语')
  }
  if (typeof crypto.loadSessionBackupPrivateKeyFromSecretStorage !== 'function') {
    throw new Error('当前客户端不支持通过安全短语恢复密钥备份')
  }
  if (typeof crypto.getSecretStorageStatus !== 'function') {
    throw new Error('当前客户端不支持读取安全备份密钥状态')
  }

  const backupInfo = await crypto.getKeyBackupInfo()
  if (!backupInfo) {
    throw new Error('无可用密钥备份')
  }

  const status = await crypto.getSecretStorageStatus()
  const keyId = status?.defaultKeyId
  if (!keyId) {
    throw new Error('账号未配置安全备份密钥，无法使用安全短语恢复')
  }

  const secretStorage = client.secretStorage
  if (typeof secretStorage?.getKey !== 'function' || typeof secretStorage?.checkKey !== 'function') {
    throw new Error('当前客户端不支持读取安全备份密钥描述')
  }

  // 优先读本地缓存；新设备尚未同步 account data 时回退服务端
  const entry = await secretStorage.getKey(keyId)
  let keyInfo = entry?.[1]
  if (!keyInfo) {
    const userId = client.getUserId?.()
    if (userId) {
      try {
        keyInfo = await safeGet<typeof keyInfo>(
          `/user/${encodeURIComponent(userId)}/account_data/m.secret_storage.key.${keyId}`
        )
      } catch {
        // 读取失败按缺少密钥描述处理
      }
    }
  }
  if (!keyInfo) {
    throw new Error('账号未配置安全备份密钥，无法使用安全短语恢复')
  }

  const passphraseInfo = (keyInfo as PassphraseStorageKeyInfo).passphrase
  if (
    passphraseInfo?.algorithm !== 'm.pbkdf2' ||
    !passphraseInfo.salt ||
    !(passphraseInfo.iterations && passphraseInfo.iterations > 0)
  ) {
    throw new Error('该安全备份密钥未配置安全短语，请改用恢复密钥恢复')
  }

  const derivedKey = await deriveRecoveryKeyFromPassphrase(
    passphrase,
    passphraseInfo.salt,
    passphraseInfo.iterations,
    passphraseInfo.bits ?? 256
  )
  const valid = await secretStorage.checkKey(derivedKey, keyInfo)
  if (!valid) {
    throw new Error('安全短语不正确，请重新输入')
  }

  // 1. 已校验的 SSSS 私钥存入内存保险箱
  storeSecretStorageKey(keyId, derivedKey)

  // 2. 由 SDK 从 SSSS 解出备份解密密钥并存进 crypto store
  await crypto.loadSessionBackupPrivateKeyFromSecretStorage()

  // 3. 用已就位的密钥恢复备份
  return crypto.restoreKeyBackup()
}
