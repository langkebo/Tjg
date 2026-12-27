/** 请求查看其他用户表情包时抛出；由 emojiList 捕获并降级为空列表。 */
export class UnsupportedEmojiUserError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedEmojiUserError'
  }
}

/**
 * 表情包/贴纸包项
 */
export interface EmojiItem {
  id: string
  name: string
  url: string
  type: 'emoji' | 'sticker'
  createdTs: number
}

/**
 * 表情包/贴纸包
 */
export interface EmojiPack {
  id: string
  name: string
  iconUrl?: string | undefined
  items: EmojiItem[]
  createdTs: number
  updatedTs: number
}
