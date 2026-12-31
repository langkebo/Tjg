import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearMatrixSessionEndpointConfig,
  getDefaultMatrixEndpointConfig,
  isValidHttpUrl,
  MATRIX_HOMESERVER_STORAGE_KEY,
  MATRIX_IDENTITY_SERVER_STORAGE_KEY,
  MATRIX_SESSION_HOMESERVER_STORAGE_KEY,
  MATRIX_SESSION_IDENTITY_SERVER_STORAGE_KEY,
  normalizeHttpUrl,
  resolveHomeserverOverride,
  resolveMatrixEndpointConfig,
  resolveMatrixRuntimeEndpointConfig,
  resolveMatrixRuntimeHomeserverUrl,
  resolveMatrixSessionEndpointConfig,
  saveMatrixHomeserverUrl,
  saveMatrixIdentityServerUrl,
  saveMatrixSessionEndpointConfig
} from '../config'
import type { StorageLike } from '../types'

const { warnMock } = vi.hoisted(() => ({
  warnMock: vi.fn()
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    warn: warnMock,
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    trace: vi.fn()
  })
}))

function createStorage(initialState: Record<string, string> = {}): StorageLike {
  const state = new Map(Object.entries(initialState))

  return {
    getItem(key) {
      return state.get(key) ?? null
    },
    setItem(key, value) {
      state.set(key, value)
    },
    removeItem(key) {
      state.delete(key)
    }
  }
}

function withMockWindowLocation<T>(callback: () => T): T {
  const previousWindow = globalThis.window

  Object.defineProperty(globalThis, 'window', {
    value: {
      __TAURI_INTERNALS__: undefined,
      location: {
        origin: 'http://localhost:6130',
        protocol: 'http:',
        port: '6130'
      }
    },
    configurable: true
  })

  try {
    return callback()
  } finally {
    if (previousWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window')
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: previousWindow,
        configurable: true
      })
    }
  }
}

describe('backend config', () => {
  beforeEach(() => {
    warnMock.mockReset()
    vi.unstubAllEnvs()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('normalizes bare hosts into http urls', () => {
    expect(normalizeHttpUrl('matrix.example.com')).toBe('http://matrix.example.com')
    expect(normalizeHttpUrl(' https://matrix.example.com ')).toBe('https://matrix.example.com')
  })

  it('validates only http and https urls', () => {
    expect(isValidHttpUrl('https://matrix.example.com')).toBe(true)
    expect(isValidHttpUrl('http://localhost:8008')).toBe(true)
    expect(isValidHttpUrl('ftp://matrix.example.com')).toBe(false)
    expect(isValidHttpUrl('not-a-url')).toBe(false)
  })

  it('falls back to defaults when storage is empty', () => {
    const storage = createStorage()

    expect(resolveMatrixEndpointConfig(storage)).toEqual(getDefaultMatrixEndpointConfig())
  })

  it('prefers stored homeserver over env defaults', () => {
    const storage = createStorage({
      [MATRIX_HOMESERVER_STORAGE_KEY]: 'https://matrix.internal'
    })

    expect(resolveMatrixEndpointConfig(storage).homeserverUrl).toBe('https://matrix.internal')
  })

  it('keeps an explicitly selected local homeserver even when the build default is remote', () => {
    const storage = createStorage({
      [MATRIX_HOMESERVER_STORAGE_KEY]: 'http://localhost:28008'
    })

    expect(resolveMatrixEndpointConfig(storage).homeserverUrl).toBe('http://localhost:28008')
    expect(storage.getItem(MATRIX_HOMESERVER_STORAGE_KEY)).toBe('http://localhost:28008')
  })

  it('persists normalized homeserver urls through the shared helper', () => {
    const storage = createStorage()

    const savedUrl = saveMatrixHomeserverUrl('matrix.internal', storage)

    expect(savedUrl).toBe('http://matrix.internal')
    expect(storage.getItem(MATRIX_HOMESERVER_STORAGE_KEY)).toBe('http://matrix.internal')
  })

  it('clears a stored identity server configuration and falls back to defaults', () => {
    const storage = createStorage({
      [MATRIX_IDENTITY_SERVER_STORAGE_KEY]: 'https://identity.example.com'
    })

    expect(saveMatrixIdentityServerUrl('', storage)).toBe('')
    expect(storage.getItem(MATRIX_IDENTITY_SERVER_STORAGE_KEY)).toBeNull()
    expect(resolveMatrixEndpointConfig(storage).identityServerUrl).toBe(
      getDefaultMatrixEndpointConfig().identityServerUrl
    )
  })

  it('rewrites local homeserver requests only when the current runtime uses the dev proxy', () => {
    withMockWindowLocation(() => {
      const expectedUrl = import.meta.env.DEV ? 'http://localhost:6130' : 'http://localhost:8008'
      const expectedLoopbackUrl = import.meta.env.DEV ? 'http://localhost:6130' : 'http://127.0.0.1:8008'

      expect(resolveMatrixRuntimeHomeserverUrl('http://localhost:8008')).toBe(expectedUrl)
      expect(resolveMatrixRuntimeHomeserverUrl('http://127.0.0.1:8008')).toBe(expectedLoopbackUrl)
    })
  })

  it('keeps the real local homeserver url in tauri runtime even during dev', () => {
    withMockWindowLocation(() => {
      ;(globalThis.window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}

      expect(resolveMatrixRuntimeHomeserverUrl('http://localhost:8008')).toBe('http://localhost:8008')
      expect(resolveMatrixRuntimeHomeserverUrl('http://127.0.0.1:8008')).toBe('http://127.0.0.1:8008')
    })
  })

  it('keeps custom homeserver urls unchanged outside the local dev proxy rewrite case', () => {
    const storage = createStorage({
      [MATRIX_HOMESERVER_STORAGE_KEY]: 'http://matrix.example.com:8008'
    })

    withMockWindowLocation(() => {
      expect(resolveMatrixRuntimeEndpointConfig(storage).homeserverUrl).toBe('http://matrix.example.com:8008')
    })
  })

  it('prefers session-bound endpoint config over the global config', () => {
    const storage = createStorage({
      [MATRIX_HOMESERVER_STORAGE_KEY]: 'https://matrix.global.example.com',
      [MATRIX_IDENTITY_SERVER_STORAGE_KEY]: 'https://identity.global.example.com',
      [MATRIX_SESSION_HOMESERVER_STORAGE_KEY]: 'https://matrix.session.example.com',
      [MATRIX_SESSION_IDENTITY_SERVER_STORAGE_KEY]: 'https://identity.session.example.com'
    })

    expect(resolveMatrixSessionEndpointConfig(storage)).toEqual({
      homeserverUrl: 'https://matrix.session.example.com',
      identityServerUrl: 'https://identity.session.example.com'
    })
  })

  it('keeps session-bound local homeserver values chosen at login', () => {
    const storage = createStorage({
      [MATRIX_HOMESERVER_STORAGE_KEY]: 'https://matrix.test',
      [MATRIX_SESSION_HOMESERVER_STORAGE_KEY]: 'http://localhost:28008',
      [MATRIX_SESSION_IDENTITY_SERVER_STORAGE_KEY]: 'https://identity.legacy.example.com'
    })

    expect(resolveMatrixSessionEndpointConfig(storage)).toEqual({
      homeserverUrl: 'http://localhost:28008',
      identityServerUrl: 'https://identity.legacy.example.com'
    })
    expect(storage.getItem(MATRIX_SESSION_HOMESERVER_STORAGE_KEY)).toBe('http://localhost:28008')
  })

  it('returns the stored homeserver override in every environment', () => {
    for (const env of ['dev-local', 'staging', 'prod']) {
      vi.stubEnv('VITE_HULA_ENV', env)
      const storage = createStorage({
        [MATRIX_HOMESERVER_STORAGE_KEY]: 'https://matrix.override.example.com'
      })

      expect(resolveHomeserverOverride(storage)).toBe('https://matrix.override.example.com')
    }
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('returns null when no homeserver override is stored', () => {
    expect(resolveHomeserverOverride(createStorage())).toBeNull()
  })

  it('honors the login-selected homeserver in prod endpoint resolution', () => {
    vi.stubEnv('VITE_HULA_ENV', 'prod')
    const storage = createStorage({
      [MATRIX_HOMESERVER_STORAGE_KEY]: 'https://selected.example.com',
      [MATRIX_SESSION_HOMESERVER_STORAGE_KEY]: 'https://session.selected.example.com'
    })

    expect(resolveMatrixEndpointConfig(storage).homeserverUrl).toBe('https://selected.example.com')
    expect(resolveMatrixSessionEndpointConfig(storage).homeserverUrl).toBe('https://session.selected.example.com')
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('persists the homeserver selection in prod', () => {
    vi.stubEnv('VITE_HULA_ENV', 'prod')
    const storage = createStorage()

    expect(saveMatrixHomeserverUrl('matrix.internal', storage)).toBe('http://matrix.internal')
    expect(storage.getItem(MATRIX_HOMESERVER_STORAGE_KEY)).toBe('http://matrix.internal')
  })

  it('persists and clears session-bound endpoint config', () => {
    const storage = createStorage()

    expect(
      saveMatrixSessionEndpointConfig({ homeserverUrl: 'matrix.session.internal', identityServerUrl: '' }, storage)
    ).toEqual({
      homeserverUrl: 'http://matrix.session.internal',
      identityServerUrl: ''
    })
    expect(storage.getItem(MATRIX_SESSION_HOMESERVER_STORAGE_KEY)).toBe('http://matrix.session.internal')
    expect(storage.getItem(MATRIX_SESSION_IDENTITY_SERVER_STORAGE_KEY)).toBeNull()

    clearMatrixSessionEndpointConfig(storage)
    expect(storage.getItem(MATRIX_SESSION_HOMESERVER_STORAGE_KEY)).toBeNull()
    expect(storage.getItem(MATRIX_SESSION_IDENTITY_SERVER_STORAGE_KEY)).toBeNull()
  })
})
