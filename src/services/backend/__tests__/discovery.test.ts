import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MATRIX_HOMESERVER_STORAGE_KEY, MATRIX_IDENTITY_SERVER_STORAGE_KEY } from '../config'
import { discoverAndSaveMatrixEndpoints, discoverMatrixEndpoints, isAllowedDiscoveredHomeserver } from '../discovery'

const { warnMock, debugMock, errorMock } = vi.hoisted(() => ({
  warnMock: vi.fn(),
  debugMock: vi.fn(),
  errorMock: vi.fn()
}))

const mockFetch = vi.fn()

vi.mock('@/services/matrix/network/runtimeFetch', () => ({
  getRuntimeAwareFetch: () => mockFetch
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    warn: warnMock,
    debug: debugMock,
    error: errorMock,
    info: vi.fn(),
    trace: vi.fn()
  })
}))

describe('matrix discovery', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    warnMock.mockReset()
    debugMock.mockReset()
    errorMock.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns explicit homeserver urls without discovery', async () => {
    const result = await discoverMatrixEndpoints('https://matrix.example.com')

    expect(result).toEqual({
      homeserverUrl: 'https://matrix.example.com',
      identityServerUrl: '',
      source: 'explicit_url'
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('resolves homeserver and identity server from .well-known', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        'm.homeserver': {
          base_url: 'https://hs.example.com'
        },
        'm.identity_server': {
          base_url: 'https://is.example.com'
        }
      })
    })

    const result = await discoverMatrixEndpoints('example.com')

    expect(mockFetch).toHaveBeenCalledWith('https://example.com/.well-known/matrix/client')
    expect(result).toEqual({
      homeserverUrl: 'https://hs.example.com',
      identityServerUrl: 'https://is.example.com',
      source: 'well_known',
      serverName: 'example.com'
    })
  })

  it('derives the homeserver from the entered server name when discovery fails', async () => {
    mockFetch.mockResolvedValue({
      ok: false
    })

    const result = await discoverMatrixEndpoints('example.com', {
      homeserverUrl: 'https://fallback.example.com',
      identityServerUrl: 'https://identity.example.com'
    })

    expect(result).toEqual({
      homeserverUrl: 'https://example.com',
      identityServerUrl: 'https://identity.example.com',
      source: 'derived_server_name',
      serverName: 'example.com'
    })
  })

  it('derives an https homeserver from server name when discovery and fallback are both unavailable', async () => {
    mockFetch.mockRejectedValue(new Error('offline'))

    const result = await discoverMatrixEndpoints('example.com')

    expect(result).toEqual({
      homeserverUrl: 'https://example.com',
      identityServerUrl: '',
      source: 'derived_server_name',
      serverName: 'example.com'
    })
  })

  it('allows only https non-localhost discovered homeservers', () => {
    expect(isAllowedDiscoveredHomeserver('https://hs.example.com', 'prod')).toBe(true)
    expect(isAllowedDiscoveredHomeserver('https://hs.example.com', 'staging')).toBe(true)
    expect(isAllowedDiscoveredHomeserver('https://hs.example.com', 'dev-local')).toBe(true)
    expect(isAllowedDiscoveredHomeserver('http://hs.example.com', 'staging')).toBe(false)
    expect(isAllowedDiscoveredHomeserver('http://localhost:8008', 'dev-local')).toBe(false)
    expect(isAllowedDiscoveredHomeserver('https://localhost:8008', 'prod')).toBe(false)
    expect(isAllowedDiscoveredHomeserver('https://127.0.0.1:8008', 'staging')).toBe(false)
    expect(isAllowedDiscoveredHomeserver('https://[::1]:8008', 'dev-local')).toBe(false)
    expect(isAllowedDiscoveredHomeserver('not-a-url', 'dev-local')).toBe(false)
  })

  it('rejects .well-known homeservers returned over http and falls back', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        'm.homeserver': {
          base_url: 'http://hs.example.com'
        }
      })
    })

    const result = await discoverMatrixEndpoints('example.com', {
      homeserverUrl: 'https://fallback.example.com'
    })

    expect(result).toEqual({
      homeserverUrl: 'https://example.com',
      identityServerUrl: '',
      source: 'derived_server_name',
      serverName: 'example.com'
    })
    expect(warnMock).toHaveBeenCalledTimes(1)
    expect(String(warnMock.mock.calls[0][0])).not.toContain('http://hs.example.com')
  })

  it('rejects .well-known homeservers pointing at localhost and derives from server name', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        'm.homeserver': {
          base_url: 'https://localhost:8008'
        }
      })
    })

    const result = await discoverMatrixEndpoints('example.com')

    expect(result).toEqual({
      homeserverUrl: 'https://example.com',
      identityServerUrl: '',
      source: 'derived_server_name',
      serverName: 'example.com'
    })
    expect(warnMock).toHaveBeenCalledTimes(1)
    expect(String(warnMock.mock.calls[0][0])).not.toContain('https://localhost:8008')
  })

  it('persists discovered endpoints into local storage', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        'm.homeserver': {
          base_url: 'https://hs.example.com'
        },
        'm.identity_server': {
          base_url: 'https://is.example.com'
        }
      })
    })

    const storage = new Map<string, string>()
    const originalWindow = globalThis.window

    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: {
          getItem(key: string) {
            return storage.get(key) ?? null
          },
          setItem(key: string, value: string) {
            storage.set(key, value)
          },
          removeItem(key: string) {
            storage.delete(key)
          }
        }
      },
      configurable: true
    })

    try {
      const result = await discoverAndSaveMatrixEndpoints('example.com')

      expect(result.homeserverUrl).toBe('https://hs.example.com')
      expect(result.identityServerUrl).toBe('https://is.example.com')
      expect(storage.get(MATRIX_HOMESERVER_STORAGE_KEY)).toBe('https://hs.example.com')
      expect(storage.get(MATRIX_IDENTITY_SERVER_STORAGE_KEY)).toBe('https://is.example.com')
    } finally {
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window')
      } else {
        Object.defineProperty(globalThis, 'window', {
          value: originalWindow,
          configurable: true
        })
      }
    }
  })
})
