export interface UploadResponse {
  content_uri?: string
  contentUri?: string
}

export interface MediaInfo {
  size?: number
  mimetype?: string
  width?: number
  height?: number
  duration?: number
}

export interface ThumbnailInfo {
  width?: number
  height?: number
  size?: number
  mimetype?: string
}

/** 给异步操作套超时保护，避免 SDK 挂起导致 UI 永久卡在加载态。 */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}
