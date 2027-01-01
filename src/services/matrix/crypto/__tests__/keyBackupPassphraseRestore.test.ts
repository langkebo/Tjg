import { deriveRecoveryKeyFromPassphrase, type MatrixClient, SecretStorage } from '@/services/matrix/sdk'
import type { CryptoApi } from '@/types/matrix-extensions'
import { clearSecretStorageKeys, hasSecretStorageKey } from '../../secretStorageKeyVault'
import { restoreKeyBackupWithSecretStoragePassphrase } from '../keyBackupPassphraseRestore'
import { buildSsssKeyDescription } from '../ssssKeyDescription'

const safeGetMock = vi.hoisted(() => vi.fn())
vi.mock('../../MatrixRequestHelper', () => ({ safeGet: safeGetMock }))

const KEY_ID = 'key-1'
const SALT = 'test-salt'
const ITERATIONS = 2000
const BITS = 256

async function buildPassphraseKeyInfo(passphrase: string) {
  const key = await deriveRecoveryKeyFromPassphrase(passphrase, SALT, ITERATIONS, BITS)
  const keyInfo = await buildSsssKeyDescription(key, {
    passphrase: { algorithm: 'm.pbkdf2', salt: SALT, iterations: ITERATIONS, bits: BITS }
  })
  return { key, keyInfo }
}

function makeCheckKey(keyInfo: { iv: string; mac: string }) {
  return vi.fn(async (key: Parameters<typeof SecretStorage.calculateKeyCheck>[0]) => {
    const { mac } = await SecretStorage.calculateKeyCheck(key, keyInfo.iv)
    return mac === keyInfo.mac
  })
}

function makeHarness(options: {
  secretStorage?: { getKey: ReturnType<typeof vi.fn>; checkKey: ReturnType<typeof vi.fn> }
}) {
  const crypto = {
    getKeyBackupInfo: vi.fn(async () => ({ version: '1' })),
    getSecretStorageStatus: vi.fn(async () => ({ ready: true, defaultKeyId: KEY_ID })),
    loadSessionBackupPrivateKeyFromSecretStorage: vi.fn(async () => undefined),
    restoreKeyBackup: vi.fn(async () => ({ imported: 4, total: 5 }))
  } as unknown as CryptoApi
  const client = {
    getUserId: () => '@alice:matrix.test',
    secretStorage: options.secretStorage
  } as unknown as MatrixClient
  return { crypto, client }
}

describe('keyBackupPassphraseRestore', () => {
  beforeEach(() => {
    clearSecretStorageKeys()
    safeGetMock.mockReset()
  })

  afterEach(() => {
    clearSecretStorageKeys()
  })

  it('PBKDF2 派生一致：同一短语与参数派生出与创建时相同的 SSSS 密钥', async () => {
    const passphrase = '  correct horse battery staple  '
    const { key: created } = await buildPassphraseKeyInfo(passphrase)
    const derived = await deriveRecoveryKeyFromPassphrase(passphrase, SALT, ITERATIONS, BITS)

    expect(Array.from(derived)).toEqual(Array.from(created))
  })

  it('创建 → 清空内存状态 → 仅凭短语恢复：派生通过校验并恢复备份密钥', async () => {
    const passphrase = '  phrase with spaces  '
    const { keyInfo } = await buildPassphraseKeyInfo(passphrase)
    // 模拟「创建后重启 / 换设备」：内存保险箱已清空
    clearSecretStorageKeys()
    expect(hasSecretStorageKey({ [KEY_ID]: {} })).toBe(false)

    const checkKey = makeCheckKey(keyInfo)
    const secretStorage = {
      getKey: vi.fn(async () => [KEY_ID, keyInfo] as [string, typeof keyInfo]),
      checkKey
    }
    const { crypto, client } = makeHarness({ secretStorage })

    const result = await restoreKeyBackupWithSecretStoragePassphrase(crypto, client, passphrase)

    expect(checkKey).toHaveBeenCalledTimes(1)
    expect(hasSecretStorageKey({ [KEY_ID]: {} })).toBe(true)
    expect(crypto.loadSessionBackupPrivateKeyFromSecretStorage).toHaveBeenCalledTimes(1)
    expect(crypto.restoreKeyBackup).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ imported: 4, total: 5 })
  })

  it('短语错误 ⇒ 立即报错，不触发备份密钥加载与恢复', async () => {
    const { keyInfo } = await buildPassphraseKeyInfo('right phrase')
    const secretStorage = {
      getKey: vi.fn(async () => [KEY_ID, keyInfo] as [string, typeof keyInfo]),
      checkKey: makeCheckKey(keyInfo)
    }
    const { crypto, client } = makeHarness({ secretStorage })

    await expect(restoreKeyBackupWithSecretStoragePassphrase(crypto, client, 'wrong phrase')).rejects.toThrow(
      '安全短语不正确'
    )
    expect(hasSecretStorageKey({ [KEY_ID]: {} })).toBe(false)
    expect(crypto.loadSessionBackupPrivateKeyFromSecretStorage).not.toHaveBeenCalled()
    expect(crypto.restoreKeyBackup).not.toHaveBeenCalled()
  })

  it('密钥描述未配置 passphrase ⇒ 提示改用恢复密钥', async () => {
    const key = await deriveRecoveryKeyFromPassphrase('legacy', SALT, ITERATIONS, BITS)
    const keyInfo = await buildSsssKeyDescription(key)
    const secretStorage = {
      getKey: vi.fn(async () => [KEY_ID, keyInfo] as [string, typeof keyInfo]),
      checkKey: vi.fn(async () => true)
    }
    const { crypto, client } = makeHarness({ secretStorage })

    await expect(restoreKeyBackupWithSecretStoragePassphrase(crypto, client, 'legacy')).rejects.toThrow(
      '未配置安全短语'
    )
  })

  it('本地缓存缺失时从服务端回退读取密钥描述并用短语恢复', async () => {
    const passphrase = 'server fallback phrase'
    const { keyInfo } = await buildPassphraseKeyInfo(passphrase)
    safeGetMock.mockResolvedValue(keyInfo)
    const secretStorage = {
      getKey: vi.fn(async () => null),
      checkKey: makeCheckKey(keyInfo)
    }
    const { crypto, client } = makeHarness({ secretStorage })

    const result = await restoreKeyBackupWithSecretStoragePassphrase(crypto, client, passphrase)

    expect(safeGetMock).toHaveBeenCalledWith(`/user/%40alice%3Amatrix.test/account_data/m.secret_storage.key.${KEY_ID}`)
    expect(result).toEqual({ imported: 4, total: 5 })
  })
})
