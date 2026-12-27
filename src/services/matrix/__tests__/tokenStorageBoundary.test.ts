import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 本地凭证与私钥边界（Task 6）。
 *
 * 锁定两条硬边界：
 * 1. 生产构建只允许 Rust IPC 加密链路存取 token；浏览器 localStorage 回退仅限 dev/test，
 *    生产命中回退路径必须 fail-closed（抛带 i18n key 的显式错误，不静默写入）；
 * 2. deviceId 本地持久化只存非敏感 deviceId，localStorage 异常时静默降级。
 */

const harness = vi.hoisted(() => ({ hasTauriRuntime: vi.fn(() => false) }))

vi.mock('@/utils/AppHarness', () => ({ hasTauriRuntime: harness.hasTauriRuntime }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

import { invoke } from '@tauri-apps/api/core'
import { PERSISTED_DEVICE_ID_STORAGE_PREFIX, WEB_ACCESS_TOKEN_STORAGE_KEY } from '@/utils/storageKeys'
import {
  clearPersistedDeviceId,
  getPersistedDeviceId,
  persistDeviceId,
  resolvePersistedDeviceId
} from '../deviceIdPersistence'
import {
  isWebSessionStoreEnabled,
  persistRefreshedToken,
  persistWebAccessToken,
  readWebAccessToken,
  TOKEN_STORAGE_UNAVAILABLE_I18N_KEY,
  TokenStorageUnavailableError,
  WEB_SESSION_FALLBACK_KEY
} from '../matrixClientPlatform'

const mockedInvoke = vi.mocked(invoke)
const TOKEN_KEY = WEB_ACCESS_TOKEN_STORAGE_KEY
const DEVICE_KEY_PREFIX = PERSISTED_DEVICE_ID_STORAGE_PREFIX

/** 按 i18n key 的点分路径读取语言包文案（首段为语言包文件名命名空间） */
function resolveLocaleMessage(locale: 'zh-CN' | 'en', i18nKey: string): unknown {
  const [namespace, ...segments] = i18nKey.split('.')
  const file = join(process.cwd(), 'locales', locale, `${namespace}.json`)
  const content = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>
  return segments.reduce<unknown>(
    (node, segment) =>
      typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined,
    content
  )
}

/**
 * 模拟真实生产构建：PROD=true，并清除测试运行器专有信号 VITEST。
 * MODE 可覆盖，用于验证 `vite build --mode test` 不会关闭 fail-closed。
 */
function enterProductionBuild(mode = 'production'): void {
  vi.stubEnv('PROD', true)
  vi.stubEnv('MODE', mode)
  vi.stubEnv('VITEST', '')
}

beforeEach(() => {
  window.localStorage.clear()
  harness.hasTauriRuntime.mockReturnValue(false)
  mockedInvoke.mockReset()
  mockedInvoke.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  harness.hasTauriRuntime.mockReturnValue(false)
})

describe('TokenStorageBackend：生产构建拒绝 localStorage 回退', () => {
  it('生产构建 + 非 Tauri 运行期：不启用 localStorage 凭证读写', () => {
    enterProductionBuild()
    expect(isWebSessionStoreEnabled()).toBe(false)
  })

  it('生产构建 + 非 Tauri 运行期：写入 token 抛出带 i18n key 的显式错误且不落盘', () => {
    enterProductionBuild()
    let captured: unknown
    try {
      persistWebAccessToken('tok-prod')
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(TokenStorageUnavailableError)
    expect(captured).toMatchObject({
      code: 'TOKEN_STORAGE_UNAVAILABLE',
      i18nKey: TOKEN_STORAGE_UNAVAILABLE_I18N_KEY
    })
    expect(TOKEN_STORAGE_UNAVAILABLE_I18N_KEY).toBe('error.storage.token_storage_unavailable')
    expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull()
  })

  it('回退拒绝错误的 i18n key 在 zh-CN / en 语言包均有定义', () => {
    expect(resolveLocaleMessage('zh-CN', TOKEN_STORAGE_UNAVAILABLE_I18N_KEY)).toMatch(/\S/)
    expect(resolveLocaleMessage('en', TOKEN_STORAGE_UNAVAILABLE_I18N_KEY)).toMatch(/\S/)
  })

  it('生产构建 + 非 Tauri 运行期：即使 localStorage 已有残留 token 也拒绝读取', () => {
    window.localStorage.setItem(TOKEN_KEY, 'legacy-tok')
    enterProductionBuild()
    expect(readWebAccessToken()).toBeNull()
  })

  it('生产构建 + 非 Tauri 运行期：persistRefreshedToken 拒绝写入且不调用 invoke', async () => {
    enterProductionBuild()
    await expect(persistRefreshedToken('uid-1', 'tok-prod', 'refresh-prod')).rejects.toMatchObject({
      code: 'TOKEN_STORAGE_UNAVAILABLE',
      i18nKey: TOKEN_STORAGE_UNAVAILABLE_I18N_KEY
    })
    await expect(persistRefreshedToken('uid-1', 'tok-prod', 'refresh-prod')).rejects.toBeInstanceOf(
      TokenStorageUnavailableError
    )
    expect(mockedInvoke).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull()
  })

  it('生产构建 + 非 Tauri 运行期：登出清理（null）不抛错且移除历史遗留 token', () => {
    window.localStorage.setItem(TOKEN_KEY, 'legacy-tok')
    enterProductionBuild()
    expect(() => persistWebAccessToken(null)).not.toThrow()
    expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull()
  })

  it('生产构建 + Tauri 运行期：登出清理（null）移除历史遗留 token', () => {
    harness.hasTauriRuntime.mockReturnValue(true)
    window.localStorage.setItem(TOKEN_KEY, 'legacy-tok')
    enterProductionBuild()
    expect(() => persistWebAccessToken(null)).not.toThrow()
    expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull()
  })

  it('生产构建清理历史 token 时 removeItem 抛错不阻塞登出', () => {
    enterProductionBuild()
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {
        throw new DOMException('denied', 'SecurityError')
      }
    })
    expect(() => persistWebAccessToken(null)).not.toThrow()
  })

  it('生产构建 + Tauri 运行期：忽略 web-fallback 开关，凭证只走 Rust IPC', async () => {
    harness.hasTauriRuntime.mockReturnValue(true)
    window.localStorage.setItem(WEB_SESSION_FALLBACK_KEY, '1')
    window.localStorage.setItem(TOKEN_KEY, 'legacy-tok')
    enterProductionBuild()

    expect(isWebSessionStoreEnabled()).toBe(false)
    expect(readWebAccessToken()).toBeNull()

    persistWebAccessToken('tok-prod-tauri')
    expect(window.localStorage.getItem(TOKEN_KEY)).toBe('legacy-tok')

    await persistRefreshedToken('uid-1', 'tok-refreshed', 'refresh-refreshed')
    expect(mockedInvoke).toHaveBeenCalledWith('update_token', {
      req: { uid: 'uid-1', token: 'tok-refreshed', refreshToken: 'refresh-refreshed' }
    })
    expect(window.localStorage.getItem(TOKEN_KEY)).toBe('legacy-tok')
  })

  it('vite build --mode test（PROD=true 且 MODE=test）仍按生产构建 fail-closed', () => {
    enterProductionBuild('test')
    expect(isWebSessionStoreEnabled()).toBe(false)
    expect(readWebAccessToken()).toBeNull()
    expect(() => persistWebAccessToken('tok-mode-test')).toThrow(TokenStorageUnavailableError)
    expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull()
  })

  it('dev/test 环境（测试运行器信号在场）：保留 localStorage 回退', async () => {
    expect(isWebSessionStoreEnabled()).toBe(true)
    persistWebAccessToken('tok-dev')
    expect(readWebAccessToken()).toBe('tok-dev')

    await persistRefreshedToken('uid-dev', 'tok-dev-2', 'refresh-dev')
    expect(mockedInvoke).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(TOKEN_KEY)).toBe('tok-dev-2')
  })
})

describe('deviceId 本地持久化（仅非敏感 deviceId）', () => {
  it('storageKeys 收敛本地存储键命名空间且保持兼容字面值', () => {
    expect(DEVICE_KEY_PREFIX).toBe('tjg.persistedDeviceId:')
    expect(TOKEN_KEY).toBe('tjg.matrix.accessToken')
  })

  it('只写入 deviceId 键值，不混入 token / 私钥等凭证', () => {
    persistDeviceId('alice:example.org', 'DEVICE-ABC-123')

    const keys = Object.keys(window.localStorage)
    expect(keys.sort()).toEqual([`${DEVICE_KEY_PREFIX}alice`, `${DEVICE_KEY_PREFIX}alice:example.org`])
    for (const key of keys) {
      expect(key.startsWith(DEVICE_KEY_PREFIX)).toBe(true)
      expect(window.localStorage.getItem(key)).toBe('DEVICE-ABC-123')
    }
    expect(getPersistedDeviceId('alice:example.org')).toBe('DEVICE-ABC-123')
    expect(resolvePersistedDeviceId('alice:example.org')).toBe('DEVICE-ABC-123')
  })

  it('按完整 MXID 写坏 localpart 时回退读取 localpart', () => {
    window.localStorage.setItem(`${DEVICE_KEY_PREFIX}alice`, 'DEVICE-LOCALPART')
    expect(resolvePersistedDeviceId('alice:example.org')).toBe('DEVICE-LOCALPART')
  })

  it('localStorage.getItem 抛异常时读取返回 null（不阻塞登录）', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError')
      },
      setItem: () => {},
      removeItem: () => {}
    })

    expect(getPersistedDeviceId('alice')).toBeNull()
    expect(resolvePersistedDeviceId('alice:example.org')).toBeNull()
  })

  it('localStorage.setItem 抛异常时写入静默降级（不阻塞登录）', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('quota exceeded', 'QuotaExceededError')
      },
      removeItem: () => {}
    })

    expect(() => persistDeviceId('alice', 'DEVICE-1')).not.toThrow()
  })

  it('localStorage.removeItem 抛异常时清理静默降级（不阻塞登出）', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {
        throw new DOMException('denied', 'SecurityError')
      }
    })

    expect(() => clearPersistedDeviceId('alice:example.org')).not.toThrow()
  })

  it('localStorage 不存在时读写清理均安全降级', () => {
    vi.stubGlobal('localStorage', undefined)

    expect(getPersistedDeviceId('alice')).toBeNull()
    expect(resolvePersistedDeviceId('alice:example.org')).toBeNull()
    expect(() => persistDeviceId('alice', 'DEVICE-1')).not.toThrow()
    expect(() => clearPersistedDeviceId('alice:example.org')).not.toThrow()
  })

  it('清理时同时删除完整 MXID 与 localpart 两个 key', () => {
    persistDeviceId('alice:example.org', 'DEVICE-1')
    clearPersistedDeviceId('alice:example.org')

    expect(window.localStorage.getItem(`${DEVICE_KEY_PREFIX}alice:example.org`)).toBeNull()
    expect(window.localStorage.getItem(`${DEVICE_KEY_PREFIX}alice`)).toBeNull()
  })

  it('空标识或空 deviceId 不写入任何键', () => {
    persistDeviceId('', 'DEVICE-1')
    persistDeviceId('alice', '')
    expect(Object.keys(window.localStorage)).toEqual([])
  })
})
