import { useAuthMediaCacheStore } from '@/stores/domains/chat/authMediaCache'
import { createLogger } from '@/utils/Logger'
import { getMatrixAccessToken, getMatrixClient, getMatrixHomeserverUrl } from '../matrixClientAccessor'
import { isClientProofEnabled } from '../network/clientAuthProof'
import { getRuntimeAwareFetch } from '../network/runtimeFetch'
import { resolveMxcToHttp } from './mxcUrl'

const logger = createLogger('AuthMediaCache')

/** 单次媒体拉取超时，避免慢资源长期占用 in-flight 槽位 */
const MEDIA_FETCH_TIMEOUT_MS = 30_000
/** 对象 URL 缓存条数上限 */
const MAX_CACHE_ENTRIES = 512
/** 对象 URL 缓存字节上限（Blob 大小之和） */
const MAX_CACHE_BYTES = 128 * 1024 * 1024

interface CachedMediaEntry {
  url: string
  size: number
  lastUsed: number
}

interface MediaManagerLike {
  getDownloadUrl?: (mxcUrl: string, options?: { useAuthentication?: boolean }) => string
  getThumbnailUrl?: (
    mxcUrl: string,
    options?: { width?: number; height?: number; method?: 'crop' | 'scale'; useAuthentication?: boolean }
  ) => string
}

interface MediaClientLike {
  getMediaManager?: () => MediaManagerLike
  getAccessToken?: () => string | null
  mxcUrlToHttp?: (mxcUrl: string, width?: number, height?: number, resizeMethod?: string) => string | null
  getProfileManager?: () => unknown
}

const cache = new Map<string, CachedMediaEntry>()
const inflight = new Map<string, Promise<string | null>>()
let cacheBytes = 0
let clock = 0

function nextClock(): number {
  clock += 1
  return clock
}

/** Proof 启用时所有媒体显示都必须经带鉴权头的 runtimeFetch，再落到 blob: 对象 URL。 */
export function isAuthenticatedMediaCacheActive(): boolean {
  return isClientProofEnabled()
}

function trackRevision(): void {
  try {
    // 读取 store 的 revision 以建立响应式依赖（缓存更新后触发调用方重算）
    void useAuthMediaCacheStore().revision
  } catch {
    // 无活动 Pinia（脚本/测试环境）时忽略
  }
}

function bumpRevision(): void {
  try {
    useAuthMediaCacheStore().bumpRevision()
  } catch {
    // 无活动 Pinia（脚本/测试环境）时忽略
  }
}

function revokeEntry(entry: CachedMediaEntry): void {
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(entry.url)
    }
  } catch {
    // 忽略 revoke 失败
  }
}

function createBlobUrl(blob: Blob): string {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('URL.createObjectURL unavailable')
  }
  return URL.createObjectURL(blob)
}

function evictIfNeeded(): void {
  while (cache.size > MAX_CACHE_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
    let oldestKey: string | null = null
    let oldest: CachedMediaEntry | null = null
    for (const [key, entry] of cache) {
      if (!oldest || entry.lastUsed < oldest.lastUsed) {
        oldest = entry
        oldestKey = key
      }
    }
    if (!oldest || !oldestKey) break
    cache.delete(oldestKey)
    cacheBytes -= oldest.size
    revokeEntry(oldest)
  }
}

function storeEntry(key: string, url: string, size: number): void {
  const previous = cache.get(key)
  if (previous) {
    cacheBytes -= previous.size
    cache.delete(key)
    revokeEntry(previous)
  }
  cache.set(key, { url, size, lastUsed: nextClock() })
  cacheBytes += size
  evictIfNeeded()
}

function lookupEntry(key: string): CachedMediaEntry | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  entry.lastUsed = nextClock()
  return entry
}

/** 相同 host（homeserver）才携带 Authorization，避免把令牌泄漏给任意外部图片主机。 */
function isHomeserverUrl(url: string): boolean {
  const homeserver = getMatrixHomeserverUrl()
  if (!homeserver) return false
  try {
    return new URL(url).origin === new URL(homeserver).origin
  } catch {
    return false
  }
}

function resolveAuthMediaHttpUrl(
  client: MediaClientLike | null | undefined,
  sourceUrl: string,
  width?: number,
  height?: number
): string | null {
  if (!sourceUrl) return null
  if (!sourceUrl.startsWith('mxc://')) return sourceUrl

  const hasThumbnailSize = width !== undefined && height !== undefined && width > 0 && height > 0
  let manager: MediaManagerLike | undefined
  try {
    manager = client?.getMediaManager?.()
  } catch {
    manager = undefined
  }

  if (manager) {
    try {
      if (hasThumbnailSize) {
        const thumbUrl = manager.getThumbnailUrl?.(sourceUrl, {
          width,
          height,
          method: 'scale',
          useAuthentication: true
        })
        if (thumbUrl) return thumbUrl
      } else {
        const downloadUrl = manager.getDownloadUrl?.(sourceUrl, { useAuthentication: true })
        if (downloadUrl) return downloadUrl
      }
    } catch (error) {
      logger.warn(`MediaManager 生成认证媒体地址失败，回退 mxcUrlToHttp: ${String(error)}`)
    }
  }

  return resolveMxcToHttp(client as Parameters<typeof resolveMxcToHttp>[0], sourceUrl, width, height)
}

/**
 * 通过 runtimeFetch 拉取媒体字节（自动携带 Bearer + 客户端 Proof）。
 * 供显示缓存与缩略图缓存/磁盘缓存复用，禁止调用方在 worker/组件内直接裸 fetch。
 */
export async function fetchMediaArrayBuffer(
  sourceUrl: string,
  options: {
    client?: MediaClientLike | null | undefined
    width?: number | undefined
    height?: number | undefined
    timeoutMs?: number | undefined
  } = {}
): Promise<{ buffer: ArrayBuffer; contentType: string }> {
  const client = options.client ?? getMatrixClient()
  const httpUrl = resolveAuthMediaHttpUrl(
    client as MediaClientLike | null | undefined,
    sourceUrl,
    options.width,
    options.height
  )
  if (!httpUrl) {
    throw new Error(`无法解析媒体地址: ${sourceUrl.slice(0, 48)}`)
  }

  const headers: Record<string, string> = {}
  if (sourceUrl.startsWith('mxc://') || isHomeserverUrl(httpUrl)) {
    const token = client?.getAccessToken?.() ?? getMatrixAccessToken()
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? MEDIA_FETCH_TIMEOUT_MS)
  try {
    const response = await getRuntimeAwareFetch()(httpUrl, {
      method: 'GET',
      headers,
      signal: controller.signal
    })
    if (!response.ok) {
      throw new Error(`媒体请求失败 HTTP ${response.status}: ${httpUrl}`)
    }
    return {
      buffer: await response.arrayBuffer(),
      contentType: response.headers.get('content-type') || 'application/octet-stream'
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 缓存代际：clear 后递增，用于丢弃登出前已发出但尚未完成的媒体拉取结果。 */
let cacheGeneration = 0

function scheduleLoad(
  key: string,
  loader: () => Promise<{ buffer: ArrayBuffer; contentType: string }>
): Promise<string | null> {
  const existing = inflight.get(key)
  if (existing) return existing

  const generation = cacheGeneration
  const task = loader()
    .then(({ buffer, contentType }) => {
      if (generation !== cacheGeneration) return null
      if (!buffer || buffer.byteLength === 0) return null
      const url = createBlobUrl(new Blob([buffer], { type: contentType }))
      storeEntry(key, url, buffer.byteLength)
      bumpRevision()
      return url
    })
    .catch((error) => {
      logger.warn(`认证媒体加载失败: ${String(error)}`)
      return null
    })
    .finally(() => {
      if (inflight.get(key) === task) {
        inflight.delete(key)
      }
    })

  inflight.set(key, task)
  return task
}

/**
 * 解析用于展示（img/video/audio 等）的媒体地址。
 *
 * - Proof 关闭：保持原直链语义（mxc 解析为 HTTP，其他原样返回）。
 * - Proof 开启：命中 blob 缓存直接返回；未命中则触发经 runtimeFetch 的异步拉取并返回 null，
 *   完成后通过 Pinia 修订号触发调用方重渲染，再次调用即返回 blob: 地址。
 */
export function resolveAuthenticatedDisplayUrl(
  client: MediaClientLike | null | undefined,
  sourceUrl: string | null | undefined,
  width?: number,
  height?: number
): string | null {
  if (!sourceUrl) return null
  if (!sourceUrl.startsWith('mxc://') && !/^https?:\/\//i.test(sourceUrl)) {
    return sourceUrl
  }

  if (!isAuthenticatedMediaCacheActive()) {
    if (sourceUrl.startsWith('mxc://')) {
      return resolveMxcToHttp(client as Parameters<typeof resolveMxcToHttp>[0], sourceUrl, width, height)
    }
    return sourceUrl
  }

  const effectiveClient = client ?? getMatrixClient()
  const sizeKey = width && height ? `:thumb:${width}x${height}` : ':download'
  const key = sourceUrl.startsWith('mxc://') ? `${sourceUrl}${sizeKey}` : `url:${sourceUrl}`

  trackRevision()
  const hit = lookupEntry(key)
  if (hit) return hit.url

  // 未命中：触发一次异步拉取，本次返回 null 作为占位
  void scheduleLoad(key, () => fetchMediaArrayBuffer(sourceUrl, { client: effectiveClient, width, height }))
  return null
}

/**
 * 异步获取可用于展示/播放的地址。
 *
 * - Proof 关闭：直接返回解析后的直链（mxc→HTTP）。
 * - Proof 开启：命中缓存直接返回 blob URL；未命中则等待 runtimeFetch 拉取完成后返回 blob URL。
 * 失败返回 null，由调用方决定降级。
 */
export async function ensureAuthenticatedMediaObjectUrl(
  client: MediaClientLike | null | undefined,
  sourceUrl: string | null | undefined,
  width?: number,
  height?: number
): Promise<string | null> {
  if (!sourceUrl) return null
  if (!sourceUrl.startsWith('mxc://') && !/^https?:\/\//i.test(sourceUrl)) return sourceUrl

  if (!isAuthenticatedMediaCacheActive()) {
    if (sourceUrl.startsWith('mxc://')) {
      return resolveMxcToHttp(client as Parameters<typeof resolveMxcToHttp>[0], sourceUrl, width, height)
    }
    return sourceUrl
  }

  const effectiveClient = client ?? getMatrixClient()
  const sizeKey = width && height ? `:thumb:${width}x${height}` : ':download'
  const key = sourceUrl.startsWith('mxc://') ? `${sourceUrl}${sizeKey}` : `url:${sourceUrl}`
  const hit = lookupEntry(key)
  if (hit) return hit.url

  return await scheduleLoad(key, () => fetchMediaArrayBuffer(sourceUrl, { client: effectiveClient, width, height }))
}

/** 公开的认证媒体地址构造（供下载/预览链路复用）。 */
export function resolveAuthenticatedMediaHttpUrl(
  client: MediaClientLike | null | undefined,
  sourceUrl: string,
  width?: number,
  height?: number
): string | null {
  return resolveAuthMediaHttpUrl(client, sourceUrl, width, height)
}

/** 头像等展示地址解析（支持 mxc:// 与远端 http(s)，供 AvatarUtils resolver 使用）。 */
export function resolveAuthenticatedMxcDisplayUrl(
  client: MediaClientLike | null | undefined,
  mediaUrl: string,
  width?: number,
  height?: number
): string | null {
  return resolveAuthenticatedDisplayUrl(client, mediaUrl, width, height)
}

/** 清理并释放全部对象 URL（登出/会话失效/测试）。 */
export function clearAuthenticatedMediaCache(): void {
  cacheGeneration += 1
  for (const entry of cache.values()) {
    revokeEntry(entry)
  }
  cache.clear()
  cacheBytes = 0
  inflight.clear()
  bumpRevision()
}

/** 仅测试用：重置内部状态。 */
export function __resetAuthMediaCacheForTests(): void {
  cacheGeneration += 1
  for (const entry of cache.values()) {
    revokeEntry(entry)
  }
  cache.clear()
  cacheBytes = 0
  inflight.clear()
  clock = 0
}

/** 仅测试用：缓存当前条目数与字节数。 */
export function __getAuthMediaCacheStatsForTests(): { entries: number; bytes: number; inflight: number } {
  return { entries: cache.size, bytes: cacheBytes, inflight: inflight.size }
}
