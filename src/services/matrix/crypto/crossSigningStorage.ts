/**
 * crossSigningStorage — 将交叉签名私钥写入 4S（SSSS）并回查确认。
 *
 * 背景：SDK `bootstrapSecretStorage` 默认等待 account_data 的 /sync 回显，
 * 在 Sliding Sync 下可能长时间挂起；而 `waitForAccountDataEcho: false` 成功后
 * 不会更新本地 account data 缓存。这里加超时保护，并通过服务端回查三个
 * m.cross_signing.* 条目确认私钥确实已入 4S，再回种本地缓存。
 */

import { type MatrixClient, MatrixEvent } from '@/services/matrix/sdk'
import type { CryptoApi } from '@/types/matrix-extensions'
import { safeGet } from '../MatrixRequestHelper'
import type { StoreCrossSigningKeysResult } from './cryptoAdapterTypes'
import { withTimeout } from './keyBackupSetupHelpers'

const STORE_TIMEOUT_MS = 20_000
const VERIFY_TIMEOUT_MS = 10_000
const VERIFY_INTERVAL_MS = 500

const CROSS_SIGNING_SECRET_TYPES = [
  'm.cross_signing.master',
  'm.cross_signing.self_signing',
  'm.cross_signing.user_signing'
] as const

type SecretStorageEntry = { iv?: string; ciphertext?: string; mac?: string }

type SecretStorageContent = { encrypted?: Record<string, SecretStorageEntry> }

interface AccountDataStoreClient {
  store?: { storeAccountDataEvents?: (events: MatrixEvent[]) => void }
}

function hasEncryptedSecret(content: SecretStorageContent | null, keyId: string): boolean {
  const entry = content?.encrypted?.[keyId]
  return Boolean(entry?.iv && entry?.ciphertext && entry?.mac)
}

function seedLocalAccountData(
  client: MatrixClient,
  entries: Array<{ type: string; content: SecretStorageContent }>
): void {
  const store = (client as MatrixClient & AccountDataStoreClient).store
  if (typeof store?.storeAccountDataEvents !== 'function') return
  store.storeAccountDataEvents(entries.map(({ type, content }) => new MatrixEvent({ type, content })))
}

async function verifyStoredOnServer(client: MatrixClient, keyId: string): Promise<boolean> {
  const userId = client.getUserId?.()
  if (!userId) return false
  const base = `/user/${encodeURIComponent(userId)}/account_data/`
  const deadline = Date.now() + VERIFY_TIMEOUT_MS
  while (Date.now() < deadline) {
    const results = await Promise.all(
      CROSS_SIGNING_SECRET_TYPES.map(async (type) => {
        try {
          const content = await safeGet<SecretStorageContent | null>(base + type)
          return { type, content }
        } catch {
          return { type, content: null }
        }
      })
    )
    if (results.every(({ content }) => hasEncryptedSecret(content, keyId))) {
      const entries = results.flatMap(({ type, content }) => (content ? [{ type, content }] : []))
      seedLocalAccountData(client, entries)
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, VERIFY_INTERVAL_MS))
  }
  return false
}

/**
 * 将已知的交叉签名私钥补存进既有的 4S（幂等），并以服务端回查确认结果。
 */
export async function storeCrossSigningKeysInSecretStorage(
  crypto: CryptoApi,
  client: MatrixClient,
  log: (msg: string) => void
): Promise<StoreCrossSigningKeysResult> {
  let wasStored = false
  try {
    const status = await crypto.getCrossSigningStatus()
    wasStored = Boolean(status.privateKeysInSecretStorage)
  } catch (err) {
    log(`读取交叉签名状态失败: ${err instanceof Error ? err.message : String(err)}`)
  }

  const storageStatus = await crypto.getSecretStorageStatus?.()
  const keyId = storageStatus?.defaultKeyId
  if (!keyId) {
    log('未找到 4S 默认密钥，无法确认交叉签名私钥已写入')
    return 'failed'
  }

  try {
    await withTimeout(
      crypto.bootstrapSecretStorage({
        setupNewSecretStorage: false,
        setupNewKeyBackup: false,
        waitForAccountDataEcho: false
      }),
      STORE_TIMEOUT_MS,
      `bootstrapSecretStorage(保存交叉签名私钥) 超时 (${STORE_TIMEOUT_MS / 1000}s)`
    )
  } catch (err) {
    log(`写入 4S 超时或失败，回查服务端确认: ${err instanceof Error ? err.message : String(err)}`)
  }

  const verified = await verifyStoredOnServer(client, keyId)
  if (!verified) {
    log('服务端 account_data 未确认交叉签名私钥已存入 4S')
    return 'failed'
  }
  return wasStored ? 'already-stored' : 'stored'
}
