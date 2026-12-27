/**
 * TJG-Client-Proof v1 签名输入构造与审计计数器。
 *
 * 私钥签名只发生在 Rust 侧；这里的纯函数用于契约测试断言前端理解与
 * `device_identity.rs` / 共享 fixture 完全一致。由 `clientAuthProof.ts` re-export，
 * 调用方仍从 `@/services/matrix/network/clientAuthProof` 导入。
 */
import { sha256Hex } from './sha256Hex'

export interface ClientProofHeadersResponse {
  proofVersion: string
  installId: string
  keyId: string
  timestamp: string
  nonce: string
  tokenHash: string
  proof: string
  publicKey?: string | null
  attestation?: string | null
}

export interface ClientProofSigningInputParts {
  installId: string
  keyId: string
  timestamp: string | number
  nonce: string
  method: string
  path: string
  tokenHash: string
  attestation?: string | null
}

/**
 * 客户端 Proof 审计计数（仅内存、只读展示，不含 proof/signature/token 原文）。
 *
 * 口径：
 * - `injected`：成功附加契约 Proof 头的请求次数；
 * - `failed`：Proof 签名 IPC 失败的次数（不含未进入签名阶段的门禁）；
 * - `replayRetried`：响应 `M_CLIENT_PROOF_REQUIRED` / `M_CLIENT_PROOF_REPLAY` 触发的一次重签重试；
 * - `blocked`：enforce 阻断次数（缺 Tauri 运行时、缺 refresh_token、签名失败、重试仍为 Proof
 *   类错误、启动门禁命中）。enforce 下签名失败属于“一次失败 + 一次阻断”，会在 `failed`
 *   与 `blocked` 各计一次；`runtime_unavailable` / `refresh_token_missing` 未发起签名，
 *   只计 `blocked`。
 */
export interface ClientProofAuditCounters {
  injected: number
  failed: number
  replayRetried: number
  blocked: number
}

export const CLIENT_PROOF_VERSION = '1'
const CLIENT_PROOF_SIGNING_PREFIX = 'v1'

/** 契约头名称与固定注入顺序（与共享 fixture 的 headers 顺序一致）。 */
export const CLIENT_PROOF_HEADER_NAMES = [
  'X-Tjg-Proof-Version',
  'X-Tjg-Install-Id',
  'X-Tjg-Key-Id',
  'X-Tjg-Timestamp',
  'X-Tjg-Nonce',
  'X-Tjg-Token-Hash',
  'X-Tjg-Proof',
  'X-Tjg-Public-Key'
] as const

/** 可选应用证明头（携带时签名原文追加第 9 行摘要）。 */
export const CLIENT_PROOF_ATTESTATION_HEADER = 'X-Tjg-Attestation'

/**
 * 拼接 TJG-Client-Proof v1 的签名载荷（默认 8 行，`\n` 分隔）。
 *
 * 携带非空 `attestation` 时按契约追加第 9 行 `sha256_hex(attestation.trim())`；
 * 未携带时保持 8 行兼容。私钥签名只发生在 Rust 侧，此纯函数用于契约测试断言
 * 前端理解与 `device_identity.rs` / 共享 fixture 完全一致。
 */
export function buildClientProofSigningInput(parts: ClientProofSigningInputParts): string {
  const lines = [
    CLIENT_PROOF_SIGNING_PREFIX,
    parts.installId,
    parts.keyId,
    String(parts.timestamp),
    parts.nonce,
    parts.method.toUpperCase(),
    parts.path,
    parts.tokenHash
  ]
  const attestation = parts.attestation?.trim()
  if (attestation) {
    lines.push(sha256Hex(attestation))
  }
  return lines.join('\n')
}

/**
 * 生成有序的契约 Proof 头条目。
 *
 * `X-Tjg-Public-Key` 仅在首次绑定匿名请求时出现；`X-Tjg-Attestation` 仅在平台采集成功时出现。
 */
export function buildClientProofHeaderEntries(proofHeaders: ClientProofHeadersResponse): Array<[string, string]> {
  const entries: Array<[string, string]> = [
    ['X-Tjg-Proof-Version', proofHeaders.proofVersion],
    ['X-Tjg-Install-Id', proofHeaders.installId],
    ['X-Tjg-Key-Id', proofHeaders.keyId],
    ['X-Tjg-Timestamp', proofHeaders.timestamp],
    ['X-Tjg-Nonce', proofHeaders.nonce],
    ['X-Tjg-Token-Hash', proofHeaders.tokenHash],
    ['X-Tjg-Proof', proofHeaders.proof]
  ]
  if (proofHeaders.publicKey) {
    entries.push(['X-Tjg-Public-Key', proofHeaders.publicKey])
  }
  const attestation = proofHeaders.attestation?.trim()
  if (attestation) {
    entries.push([CLIENT_PROOF_ATTESTATION_HEADER, attestation])
  }
  return entries
}

const auditCounters: ClientProofAuditCounters = {
  injected: 0,
  failed: 0,
  replayRetried: 0,
  blocked: 0
}

/** 读取客户端 Proof 审计计数快照（只读副本，供诊断面板展示）。 */
export function getClientProofAuditCounters(): ClientProofAuditCounters {
  return { ...auditCounters }
}

/** 测试/诊断重置：清空客户端 Proof 审计计数。 */
export function resetClientProofAuditCounters(): void {
  auditCounters.injected = 0
  auditCounters.failed = 0
  auditCounters.replayRetried = 0
  auditCounters.blocked = 0
}

/** 记录一次已注入契约 Proof 头的请求（诊断只读计数）。 */
export function recordClientProofInjected(): void {
  auditCounters.injected += 1
}

/** 记录一次 Proof 签名 IPC 失败（未进入签名阶段的门禁不计入此数）。 */
export function recordClientProofFailed(): void {
  auditCounters.failed += 1
}

/** 记录一次 M_CLIENT_PROOF_REPLAY / REQUIRED 触发的重签重试。 */
export function recordClientProofReplayRetried(): void {
  auditCounters.replayRetried += 1
}

/** 记录一次 enforce/启动门禁阻断（缺运行时、缺 refresh_token、签名失败、Proof 类重试失败）。 */
export function recordClientProofBlocked(): void {
  auditCounters.blocked += 1
}
