import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthMediaCacheStore } from '@/stores/domains/chat/authMediaCache'
import {
  __getAuthMediaCacheStatsForTests,
  __resetAuthMediaCacheForTests,
  clearAuthenticatedMediaCache,
  ensureAuthenticatedMediaObjectUrl,
  fetchMediaArrayBuffer,
  resolveAuthenticatedDisplayUrl
} from '../authMediaCache'

const fetchMock = vi.fn()
const downloadUrlMock = vi.fn()
const thumbnailUrlMock = vi.fn()

const fakeClient = {
  getMediaManager: () => ({
    getDownloadUrl: downloadUrlMock,
    getThumbnailUrl: thumbnailUrlMock
  }),
  getAccessToken: () => 'test-token'
}

vi.mock('@/services/matrix/network/clientAuthProof', () => ({
  isClientProofEnabled: vi.fn(() => true)
}))

vi.mock('@/services/matrix/network/runtimeFetch', () => ({
  getRuntimeAwareFetch: () => fetchMock
}))

vi.mock('../../matrixClientAccessor', () => ({
  getMatrixAccessToken: () => 'test-token',
  getMatrixClient: () => fakeClient,
  getMatrixHomeserverUrl: () => 'https://matrix.example'
}))

let objectUrlCounter = 0
const createObjectUrlMock = vi.fn(() => `blob:mock-${++objectUrlCounter}`)
const revokeObjectUrlMock = vi.fn()

function mockResponse(bytes = [1, 2, 3], contentType = 'image/png') {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': contentType }),
    arrayBuffer: async () => new Uint8Array(bytes).buffer
  }
}

describe('authMediaCache', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    __resetAuthMediaCacheForTests()
    objectUrlCounter = 0
    fetchMock.mockReset()
    downloadUrlMock.mockReset()
    thumbnailUrlMock.mockReset()
    createObjectUrlMock.mockClear()
    revokeObjectUrlMock.mockClear()

    downloadUrlMock.mockImplementation(
      (mxc: string, options?: { useAuthentication?: boolean }) =>
        `https://matrix.example/_matrix/client/v1/media/download/${encodeURIComponent(mxc)}?auth=${String(options?.useAuthentication)}`
    )
    thumbnailUrlMock.mockImplementation(
      (mxc: string, options?: { width?: number; height?: number; useAuthentication?: boolean; method?: string }) =>
        `https://matrix.example/_matrix/client/v1/media/thumbnail/${encodeURIComponent(mxc)}?w=${options?.width}&h=${options?.height}&method=${options?.method}&auth=${String(options?.useAuthentication)}`
    )
    fetchMock.mockResolvedValue(mockResponse())
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: createObjectUrlMock,
        revokeObjectURL: revokeObjectUrlMock
      })
    )
  })

  afterEach(() => {
    __resetAuthMediaCacheForTests()
    vi.unstubAllGlobals()
  })

  it('fetches mxc media with authenticated endpoint + Authorization, then serves a cached blob URL', async () => {
    const first = resolveAuthenticatedDisplayUrl(fakeClient, 'mxc://matrix.example/abc')
    expect(first).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(downloadUrlMock).toHaveBeenCalledWith('mxc://matrix.example/abc', { useAuthentication: true })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toContain('/_matrix/client/v1/media/download/')
    expect(url).not.toContain('access_token=')
    expect(init.headers.Authorization).toBe('Bearer test-token')

    await vi.waitFor(() => {
      expect(useAuthMediaCacheStore().revision).toBe(1)
    })

    const second = resolveAuthenticatedDisplayUrl(fakeClient, 'mxc://matrix.example/abc')
    expect(second).toBe('blob:mock-1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(createObjectUrlMock).toHaveBeenCalledTimes(1)
  })

  it('uses authenticated thumbnail endpoint with dimensions for sized avatar/image requests', async () => {
    resolveAuthenticatedDisplayUrl(fakeClient, 'mxc://matrix.example/avatar', 64, 64)
    expect(thumbnailUrlMock).toHaveBeenCalledWith('mxc://matrix.example/avatar', {
      width: 64,
      height: 64,
      method: 'scale',
      useAuthentication: true
    })
    await vi.waitFor(() => {
      expect(useAuthMediaCacheStore().revision).toBeGreaterThan(0)
    })
    expect(resolveAuthenticatedDisplayUrl(fakeClient, 'mxc://matrix.example/avatar', 64, 64)).toBe('blob:mock-1')
  })

  it('deduplicates concurrent display resolution into a single fetch', async () => {
    resolveAuthenticatedDisplayUrl(fakeClient, 'mxc://matrix.example/abc')
    resolveAuthenticatedDisplayUrl(fakeClient, 'mxc://matrix.example/abc')
    resolveAuthenticatedDisplayUrl(fakeClient, 'mxc://matrix.example/abc')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(resolveAuthenticatedDisplayUrl(fakeClient, 'mxc://matrix.example/abc')).toBe('blob:mock-1')
    })
  })

  it('ensureAuthenticatedMediaObjectUrl awaits the blob URL for playback/async callers', async () => {
    const resolved = await ensureAuthenticatedMediaObjectUrl(fakeClient, 'mxc://matrix.example/voice')
    expect(resolved).toBe('blob:mock-1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not send Authorization when fetching an external image host', async () => {
    await ensureAuthenticatedMediaObjectUrl(fakeClient, 'https://cdn.example.com/preview.png')
    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers.Authorization).toBeUndefined()
  })

  it('clearAuthenticatedMediaCache revokes object URLs and forces refetch afterwards', async () => {
    await ensureAuthenticatedMediaObjectUrl(fakeClient, 'mxc://matrix.example/abc')
    const store = useAuthMediaCacheStore()
    const revisionAfterLoad = store.revision

    clearAuthenticatedMediaCache()
    expect(revokeObjectUrlMock).toHaveBeenCalledWith('blob:mock-1')
    expect(store.revision).toBeGreaterThan(revisionAfterLoad)
    expect(__getAuthMediaCacheStatsForTests().entries).toBe(0)

    const again = await ensureAuthenticatedMediaObjectUrl(fakeClient, 'mxc://matrix.example/abc')
    expect(again).toBe('blob:mock-2')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('passes through local, blob and data URLs without dropping them', async () => {
    expect(resolveAuthenticatedDisplayUrl(fakeClient, '/assets/emoji.png')).toBe('/assets/emoji.png')
    expect(resolveAuthenticatedDisplayUrl(fakeClient, 'blob:http://localhost/abc')).toBe('blob:http://localhost/abc')
    expect(await ensureAuthenticatedMediaObjectUrl(fakeClient, 'data:image/png;base64,AAAA')).toBe(
      'data:image/png;base64,AAAA'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('discards in-flight loads that finish after logout cleanup', async () => {
    let resolveFetch: ((value: ReturnType<typeof mockResponse>) => void) | undefined
    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve
      })
    )
    const pending = ensureAuthenticatedMediaObjectUrl(fakeClient, 'mxc://matrix.example/after-logout')
    expect(__getAuthMediaCacheStatsForTests().inflight).toBe(1)

    clearAuthenticatedMediaCache()
    const store = useAuthMediaCacheStore()
    const revisionAfterClear = store.revision

    resolveFetch?.(mockResponse())
    await expect(pending).resolves.toBeNull()

    expect(createObjectUrlMock).not.toHaveBeenCalled()
    expect(store.revision).toBe(revisionAfterClear)
    expect(__getAuthMediaCacheStatsForTests()).toEqual({ entries: 0, bytes: 0, inflight: 0 })
  })

  it('fetchMediaArrayBuffer returns bytes and content type for the thumbnail cache', async () => {
    const result = await fetchMediaArrayBuffer('mxc://matrix.example/thumb', { width: 128, height: 128 })
    expect(new Uint8Array(result.buffer)).toEqual(new Uint8Array([1, 2, 3]))
    expect(result.contentType).toBe('image/png')
    expect(thumbnailUrlMock).toHaveBeenCalledWith('mxc://matrix.example/thumb', {
      width: 128,
      height: 128,
      method: 'scale',
      useAuthentication: true
    })
  })
})
