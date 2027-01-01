import { cryptoSDKAdapter } from '@/services/matrix/crypto/CryptoSDKAdapter'

export { toSafeUiErrorMessage } from './uiErrorMessage'

import { createLogger } from '@/utils/Logger'

const logger = createLogger('CrossSigningBackup')

/**
 * 交叉签名创建后尝试把私钥写入 4S；
 * 4S 尚未就绪时不阻断流程，由后续「密钥备份」步骤创建 4S 后再重试。
 */
export async function setupCrossSigningAndStore(context: string, password: string): Promise<void> {
  await cryptoSDKAdapter.setupCrossSigning({ password })
  try {
    const stored = await cryptoSDKAdapter.storeCrossSigningKeysInSecretStorage()
    if (stored === 'stored' || stored === 'already-stored') {
      logger.info(`${context}: cross-signing keys stored in secret storage (${stored})`)
    }
  } catch (err) {
    logger.warn(`${context}: failed to store cross-signing keys in secret storage, will retry in backup step:`, err)
  }
}

/**
 * 4S 就绪后确认交叉签名私钥已写入，否则抛出带提示文案的错误阻断「完成」。
 */
export async function ensureCrossSigningStored(message: string): Promise<void> {
  const stored = await cryptoSDKAdapter.storeCrossSigningKeysInSecretStorage()
  if (stored !== 'stored' && stored !== 'already-stored') {
    throw new Error(message)
  }
}
