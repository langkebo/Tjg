import type { IContent, MatrixClient } from '@/services/matrix/sdk'
import type { SearchEventContext } from '@/types/matrix-api'

export interface UserSearchResult {
  userId: string
  displayName?: string | undefined
  avatarUrl?: string | undefined
}

export interface SearchResult {
  roomId: string
  eventId: string
  sender: string
  content: IContent
  timestamp: number
  roomName?: string | undefined
  context?: SearchEventContext | undefined
}

export interface MatrixSearchEventResult {
  result: {
    room_id: string
    event_id: string
    sender: string
    content: IContent
    origin_server_ts: number
  }
  context?: {
    profile_info?: Record<string, { displayname?: string }>
    events_before?: unknown[]
    events_after?: unknown[]
  }
}

export interface MatrixSearchResponse {
  search_categories?: {
    room_events?: {
      results?: MatrixSearchEventResult[]
      count?: number
      highlights?: string[]
    }
  }
}

export type SearchSource = 'remote' | 'local' | 'hybrid'

export interface SearchMessagesOptions {
  roomId?: string
  limit?: number
  beforeLimit?: number
  afterLimit?: number
  source?: SearchSource
}

/**
 * SearchManager 实例类型。
 *
 * 注：`matrix-js-sdk/search` 子路径在 package.json exports 中未导出，
 * 但 MatrixClient.getSearchManager() 已在 matrix-client-extensions.d.ts 中声明，
 * 这里通过 MatrixClient 访问器返回类型派生，保持与其他 Manager 一致的类型模式。
 */
export type SearchManagerInstance = ReturnType<NonNullable<MatrixClient['getSearchManager']>>

export interface ServerRoomSearchResult {
  room_id: string
  name?: string
  avatar_url?: string
  num_joined_members?: number
}
