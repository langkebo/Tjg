/**
 * 生产 `VITE_CLIENT_PROOF_MODE=enforce` 启动门禁。
 *
 * 浏览器构建产物不得作为正式客户端使用：缺少 Tauri 运行时（无 Rust 设备身份与签名能力）
 * 时直接渲染不支持提示并终止应用初始化。
 */
import { isClientProofRuntimeBlocked } from '@/services/matrix/network/clientAuthProof'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('ClientProofGate')

const BLOCKED_TITLE = '请在 TJG 官方客户端内使用'
const BLOCKED_DESCRIPTION = '当前运行环境不受支持，请通过官方桌面端或移动端应用访问。'
const BLOCKED_DESCRIPTION_EN = 'Unsupported runtime. Please use the official TJG desktop or mobile app.'

/** 命中门禁时渲染提示页并返回 true（调用方必须停止初始化）。 */
export function enforceClientProofStartupGate(): boolean {
  if (!isClientProofRuntimeBlocked()) return false
  logger.error('生产 enforce 模式下缺少 Tauri 运行时，已阻止应用初始化')
  if (typeof document === 'undefined') return true
  const container = document.getElementById('app')
  if (!container) return true
  container.replaceChildren()
  const wrapper = document.createElement('main')
  wrapper.setAttribute('role', 'alert')
  wrapper.setAttribute('data-tjg-client-proof-gate', 'blocked')
  wrapper.className = 'flex min-h-screen flex-col items-center justify-center gap-3 p-6 text-center'
  const title = document.createElement('h1')
  title.textContent = BLOCKED_TITLE
  const description = document.createElement('p')
  description.textContent = BLOCKED_DESCRIPTION
  const descriptionEn = document.createElement('p')
  descriptionEn.textContent = BLOCKED_DESCRIPTION_EN
  wrapper.append(title, description, descriptionEn)
  container.appendChild(wrapper)
  return true
}
