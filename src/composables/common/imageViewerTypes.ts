/**
 * 图片查看器独立窗口的载荷。
 * 独立窗口拥有独立的 JS 上下文，无法读取主窗口的 Pinia 状态，
 * 因此列表、原始地址与本地文件信息统一通过窗口载荷传递。
 */
export interface ImageViewerPayload {
  /** 展示用地址（与 originalList、localPaths 等按索引对齐） */
  list: string[]
  /** 当前图片索引 */
  index: number
  /** 原始地址（mxc/http），用于另存为 */
  originalList: string[]
  /** 本地绝对路径，空字符串表示无本地副本 */
  localPaths: string[]
  /** MIME 类型 */
  mimeTypes: string[]
  /** 加密附件描述（未加密为 null） */
  encryptedFiles: (Record<string, unknown> | null)[]
  /** 下载/另存为使用的文件名 */
  fileNames: string[]
}

export interface ResolvedImageItem {
  url: string
  displayUrl: string
  localPath: string
  mimeType: string
  encryptedFile: Record<string, unknown> | null
  fileName: string
}
