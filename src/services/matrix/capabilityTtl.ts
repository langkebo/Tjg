/**
 * 能力快照 TTL 解析（服务层与能力 store 共用）。
 *
 * 默认 5 分钟；可由构建期 `VITE_CAPABILITY_TTL_MS` 覆盖（毫秒），
 * 范围由 `build/validateEnv.mjs` 在构建期校验，运行时越界值收敛到合法区间。
 */
export const DEFAULT_CAPABILITY_TTL_MS = 5 * 60 * 1000
export const MIN_CAPABILITY_TTL_MS = 1000
export const MAX_CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000

/** 解析能力快照 TTL（毫秒）；缺失或非法值回退默认 5 分钟，越界值收敛到合法区间 */
export function resolveCapabilityTtlMs(raw: string | undefined = import.meta.env?.VITE_CAPABILITY_TTL_MS): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_CAPABILITY_TTL_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_CAPABILITY_TTL_MS
  return Math.min(MAX_CAPABILITY_TTL_MS, Math.max(MIN_CAPABILITY_TTL_MS, Math.floor(parsed)))
}
