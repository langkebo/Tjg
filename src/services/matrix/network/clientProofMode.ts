import { hasTauriRuntime } from '@/utils/AppHarness'
import { isProductionBuild } from '@/utils/productionBuild'

export type ClientProofMode = 'off' | 'audit' | 'enforce'

/** 解析 `VITE_CLIENT_PROOF_MODE`，非法值回退 `off`。 */
export function resolveClientProofMode(raw: string | undefined): ClientProofMode {
  const normalized = String(raw ?? '')
    .trim()
    .toLowerCase()
  if (normalized === 'audit' || normalized === 'enforce') return normalized
  return 'off'
}

/** 读取构建期 `VITE_CLIENT_PROOF_MODE` 开关；未配置或非法值一律按 `off` 处理。 */
export function getClientProofMode(): ClientProofMode {
  return resolveClientProofMode(import.meta.env.VITE_CLIENT_PROOF_MODE)
}

/** 关闭模式下不注入任何 Proof 逻辑。 */
export function isClientProofEnabled(): boolean {
  return getClientProofMode() !== 'off'
}

/** 当前是否处于 `enforce`（生产强制 Proof）模式。 */
export function isClientProofEnforced(): boolean {
  return getClientProofMode() === 'enforce'
}

/** 生产构建 + `enforce` 且缺少 Tauri 运行时：应停止应用初始化。 */
export function isClientProofRuntimeBlocked(): boolean {
  return isProductionBuild() && isClientProofEnforced() && !hasTauriRuntime()
}

/** 生产构建 + `enforce` 时禁止运行时回退到浏览器 fetch。 */
export function isClientProofBrowserFallbackForbidden(): boolean {
  return isProductionBuild() && isClientProofEnforced()
}

/** 生产构建 + `enforce` 时启动须校验设备身份密钥可用（失败拒绝启动）。 */
export function isClientProofStartupVerificationRequired(): boolean {
  return isProductionBuild() && isClientProofEnforced()
}
