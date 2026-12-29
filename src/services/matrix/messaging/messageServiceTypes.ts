import type { MsgEnum } from '@/enums'

export interface SendMessagePayload {
  id?: string
  roomId: string
  msgType: MsgEnum
  body: unknown
  /** 客户端事务 ID：由临时消息 ID 派生，重试/离线重放共用同一值以触发服务端去重 */
  txId?: string
  burnAfterRead?: boolean
  burnExpiresInMs?: number
}
