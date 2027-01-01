import { type CryptoCallbacks, MatrixEvent } from '@/services/matrix/sdk'
import { createLogger } from '@/utils/Logger'
import { unknownToObject } from '@/utils/typeGuard'
import { getMatrixClient } from './matrixClientAccessor'
import { getSecretStorageKey, storeSecretStorageKey } from './secretStorageKeyVault'

const logger = createLogger('SecretStorageCallbacks')

/**
 * 构造 SDK 的 SSSS 加解密回调。
 *
 * 安全约定：
 * - 私钥只经 {@link ./secretStorageKeyVault} 驻留内存，**不写任何持久化存储**。
 *   历史缺陷把原始私钥 base64 写进 sessionStorage，登出不清除且可被同源脚本读取。
 * - 未载入密钥时返回 `null`，让 SDK 走"密钥不可用"分支，而不是静默用错密钥。
 *
 * @returns 可直接传给 `createClient({ cryptoCallbacks })` 的回调对象
 */
export function createSecretStorageCryptoCallbacks(): CryptoCallbacks {
  return {
    getSecretStorageKey: async (opts) => {
      const found = getSecretStorageKey(opts.keys)
      if (found) {
        logger.debug(`命中内存保险箱中的 SSSS 私钥: keyId=${found[0]}`)
      }
      return found
    },
    cacheSecretStorageKey: (keyId: string, keyInfo: unknown, key: Uint8Array) => {
      // SDK 在校验通过后回调，此处缓存到内存（绝不落盘）
      storeSecretStorageKey(keyId, key)
      // SDK bootstrapSecretStorage 设置 waitForAccountDataEcho:false 时不会更新本地
      // account data 缓存；在 setDefaultKeyId 之后立即回种，避免后续 storeSecret 用旧 keyId。
      const store = getMatrixClient()?.store
      const info = unknownToObject(keyInfo)
      if (store?.storeAccountDataEvents && info) {
        store.storeAccountDataEvents([
          new MatrixEvent({ type: `m.secret_storage.key.${keyId}`, content: { ...info } }),
          new MatrixEvent({ type: 'm.secret_storage.default_key', content: { key: keyId } })
        ])
      }
    }
  }
}
