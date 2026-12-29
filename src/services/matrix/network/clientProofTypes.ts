export type ClientProofFailureReason =
  | 'client_proof_failed'
  | 'runtime_unavailable'
  | 'refresh_token_missing'
  | 'sign_failed'
  | 'identity_unavailable'

/** 客户端 Proof 处理失败（enforce 模式抛出，供上层展示错误）。 */
export class ClientProofError extends Error {
  readonly reason: ClientProofFailureReason

  constructor(
    message: string,
    reason: ClientProofFailureReason = 'client_proof_failed',
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = 'ClientProofError'
    this.reason = reason
  }
}

export interface ClientDeviceIdentityView {
  installId: string
  keyId: string
  publicKey: string
  algorithm: string
  proofVersion: string
  /** 私钥保管方式：移动端硬件 Keystore/Secure Enclave 为 hardware，软件回退为 software。 */
  backing?: 'hardware' | 'software'
  /** 移动端应使用硬件密钥但回退到软件密钥时为 true。 */
  degraded?: boolean
}

export type ClientKeyBacking = 'hardware' | 'software' | 'unknown'

export interface ClientDeviceIdentityHealth {
  backing: ClientKeyBacking
  degraded: boolean
  updatedAt: number
}
