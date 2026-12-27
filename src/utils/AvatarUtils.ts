/**
 * 用于处理头像相关操作的实用类
 */
import { padZero } from '@/utils/StringUtils'

export class AvatarUtils {
  private static readonly DEFAULT_AVATAR_RANGE = {
    start: '001',
    end: '022'
  }

  private static readonly RANGE_START = parseInt(AvatarUtils.DEFAULT_AVATAR_RANGE.start, 10)
  private static readonly RANGE_END = parseInt(AvatarUtils.DEFAULT_AVATAR_RANGE.end, 10)

  private static readonly DEFAULT = '/logo.png'

  /** Memoization cache: avatar input -> resolved URL */
  private static readonly cache = new Map<string, string>()

  /** Pluggable mxc:// resolver — registered by MatrixClientService at app startup */
  private static mxcResolver: ((mxcUrl: string, width?: number, height?: number) => string | null) | null = null

  /**
   * 注册 mxc:// URL 解析器（由 MatrixClientService 在客户端初始化后调用）
   * @param resolver - 将 mxc:// URL 转换为 HTTPS URL 的函数，返回 null 表示解析失败
   */
  static setMxcResolver(resolver: ((mxcUrl: string, width?: number, height?: number) => string | null) | null): void {
    AvatarUtils.mxcResolver = resolver
    AvatarUtils.cache.clear()
  }

  /**
   * 检查头像字符串是否为默认头像 (001-022)
   */
  public static isDefaultAvatar(avatar: string): boolean {
    if (avatar?.length !== 3) return false
    const num = parseInt(avatar, 10)
    if (isNaN(num)) return false
    return num >= AvatarUtils.RANGE_START && num <= AvatarUtils.RANGE_END
  }

  /**
   * 根据头像值获取头像URL（带 memoization 缓存）
   * @param avatar - 头像字符串、URL 或 mxc:// URI
   * @param size - 可选尺寸（像素），用于生成缩略图 URL
   */
  public static getAvatarUrl(avatar: string | null | undefined, size?: number): string {
    if (!avatar) return AvatarUtils.DEFAULT
    const rawAvatar = avatar.trim()

    // mxc / 远端 http 头像在 Proof 模式下由认证媒体缓存异步解析为 blob URL：
    // 不能把「加载中/默认头像」的中间结果写进永久缓存，否则缓存就绪后仍返回旧值。
    if (AvatarUtils.shouldBypassCache(rawAvatar)) {
      return AvatarUtils.resolveAvatarUrl(rawAvatar, size)
    }

    const cacheKey = size ? `${rawAvatar}:${size}` : rawAvatar
    const cached = AvatarUtils.cache.get(cacheKey)
    if (cached !== undefined) return cached

    const result = AvatarUtils.resolveAvatarUrl(rawAvatar, size)
    AvatarUtils.cache.set(cacheKey, result)
    return result
  }

  /**
   * 批量预解析头像 URL
   */
  public static batchResolve(avatars: (string | null | undefined)[], size?: number): void {
    for (const avatar of avatars) {
      if (avatar) {
        const rawAvatar = avatar.trim()
        if (AvatarUtils.shouldBypassCache(rawAvatar)) {
          void AvatarUtils.resolveAvatarUrl(rawAvatar, size)
          continue
        }
        const cacheKey = size ? `${rawAvatar}:${size}` : rawAvatar
        if (!AvatarUtils.cache.has(cacheKey)) {
          AvatarUtils.cache.set(cacheKey, AvatarUtils.resolveAvatarUrl(rawAvatar, size))
        }
      }
    }
  }

  /**
   * 清除缓存
   */
  public static clearCache(avatar?: string): void {
    if (avatar) {
      const rawAvatar = avatar.trim()
      AvatarUtils.cache.delete(rawAvatar)
      for (const key of AvatarUtils.cache.keys()) {
        if (key.startsWith(`${rawAvatar}:`)) {
          AvatarUtils.cache.delete(key)
        }
      }
    } else {
      AvatarUtils.cache.clear()
    }
  }

  /**
   * 为头像 URL 添加缓存破坏参数，用于强制浏览器重新加载图片
   */
  public static bustCache(url: string): string {
    if (!url || url.startsWith('/avatar/') || url === AvatarUtils.DEFAULT) return url
    const separator = url.includes('?') ? '&' : '?'
    return `${url}${separator}_t=${Date.now()}`
  }

  /**
   * 从本地头像库中随机选取一个默认头像编号 (001-022)
   */
  public static getRandomDefaultAvatar(): string {
    const range = AvatarUtils.RANGE_END - AvatarUtils.RANGE_START + 1
    const num = Math.floor(Math.random() * range) + AvatarUtils.RANGE_START
    return padZero(num, 3)
  }

  private static isRemoteMediaUrl(avatar: string): boolean {
    if (avatar.startsWith('mxc://')) return true
    if (!/^https?:\/\//i.test(avatar)) return false
    // Tauri convertFileSrc / 本地资源地址不走认证媒体缓存
    return !avatar.includes('asset.localhost') && !avatar.startsWith('asset://')
  }

  private static shouldBypassCache(avatar: string): boolean {
    return Boolean(AvatarUtils.mxcResolver) && AvatarUtils.isRemoteMediaUrl(avatar)
  }

  private static resolveAvatarUrl(avatar: string, size?: number): string {
    if (AvatarUtils.isDefaultAvatar(avatar)) {
      return `/avatar/${avatar}.webp`
    }

    // 本地站点资源 / 已生成的 blob / data / asset 地址直接透传
    if (
      avatar.startsWith('/') ||
      avatar.startsWith('blob:') ||
      avatar.startsWith('data:') ||
      avatar.startsWith('asset://') ||
      avatar.includes('asset.localhost')
    ) {
      return avatar
    }

    if (avatar.startsWith('mxc://')) {
      if (AvatarUtils.mxcResolver) {
        const resolved = size ? AvatarUtils.mxcResolver(avatar, size, size) : AvatarUtils.mxcResolver(avatar)
        if (resolved) return resolved
      }
      return AvatarUtils.DEFAULT
    }

    try {
      const parsed = new URL(avatar)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        if (AvatarUtils.mxcResolver && AvatarUtils.isRemoteMediaUrl(avatar)) {
          const resolved = size ? AvatarUtils.mxcResolver(avatar, size, size) : AvatarUtils.mxcResolver(avatar)
          return resolved || AvatarUtils.DEFAULT
        }
        return parsed.toString()
      }
    } catch {
      if (/^[a-z0-9_-]+$/i.test(avatar)) {
        return `/avatar/${avatar}.webp`
      }
    }

    return AvatarUtils.DEFAULT
  }
}
