import { defineStore } from 'pinia'
import { ref } from 'vue'

/**
 * 认证媒体缓存修订号。
 *
 * 媒体 Blob 对象 URL 由 `services/matrix/media/authMediaCache` 异步拉取；
 * 模板/计算属性在调用显示解析函数时读取 `revision`，缓存就绪或清理后自增，
 * 从而让头像、图片等调用方自动重新渲染并拿到最新对象 URL。
 */
export const useAuthMediaCacheStore = defineStore('authMediaCache', () => {
  const revision = ref(0)

  function bumpRevision(): void {
    revision.value += 1
  }

  function reset(): void {
    revision.value += 1
  }

  return { revision, bumpRevision, reset }
})
