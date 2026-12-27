/**
 * 生产 `VITE_CLIENT_PROOF_MODE=enforce` 启动门禁。
 *
 * 浏览器构建产物不得作为正式客户端使用：缺少 Tauri 运行时（无 Rust 设备身份与签名能力）
 * 时直接渲染不支持提示并终止应用初始化；Tauri 运行时下进一步校验设备身份密钥可生成/读取，
 * 失败时仅在生产 enforce（app_only）模式拒绝启动，audit/off 保持原有行为。
 */
import {
  ClientProofError,
  getClientDeviceIdentity,
  isClientProofRuntimeBlocked,
  isClientProofStartupVerificationRequired,
  recordClientProofBlocked,
  reportClientDeviceIdentityHealth
} from '@/services/matrix/network/clientAuthProof'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('ClientProofGate')

const BLOCKED_TITLE = '请在 TJG 官方客户端内使用'
const BLOCKED_DESCRIPTION = '当前运行环境不受支持，请通过官方桌面端或移动端应用访问。'
const BLOCKED_DESCRIPTION_EN = 'Unsupported runtime. Please use the official TJG desktop or mobile app.'
const IDENTITY_FAILED_TITLE = '客户端安全密钥不可用'
const IDENTITY_FAILED_DESCRIPTION = '无法读取或生成设备身份密钥，请检查系统钥匙串/安全存储后重新启动应用。'
const IDENTITY_FAILED_DESCRIPTION_EN =
  'Client device identity is unavailable. Check the system keychain/secure storage and restart the app.'

function renderBlockedPage(
  marker: string,
  titleText: string,
  descriptionText: string,
  descriptionEnText: string
): void {
  if (typeof document === 'undefined') return
  const container = document.getElementById('app')
  if (!container) return
  container.replaceChildren()
  const wrapper = document.createElement('main')
  wrapper.setAttribute('role', 'alert')
  wrapper.setAttribute('data-tjg-client-proof-gate', marker)
  wrapper.className = 'flex min-h-screen flex-col items-center justify-center gap-3 p-6 text-center'
  const title = document.createElement('h1')
  title.textContent = titleText
  const description = document.createElement('p')
  description.textContent = descriptionText
  const descriptionEn = document.createElement('p')
  descriptionEn.textContent = descriptionEnText
  wrapper.append(title, description, descriptionEn)
  container.appendChild(wrapper)
}

/** 命中运行时门禁时渲染提示页并返回 true（调用方必须停止初始化）。 */
export function enforceClientProofStartupGate(): boolean {
  if (!isClientProofRuntimeBlocked()) return false
  recordClientProofBlocked()
  logger.error('生产 enforce 模式下缺少 Tauri 运行时，已阻止应用初始化')
  renderBlockedPage('blocked', BLOCKED_TITLE, BLOCKED_DESCRIPTION, BLOCKED_DESCRIPTION_EN)
  return true
}

/**
 * 生产 enforce 模式下启动前校验设备身份密钥可生成/读取。
 *
 * @returns 命中门禁（身份不可用并已渲染明确错误页）时返回 true，调用方必须停止初始化
 */
export async function enforceClientProofIdentityGate(): Promise<boolean> {
  if (!isClientProofStartupVerificationRequired()) return false
  try {
    await getClientDeviceIdentity()
    void reportClientDeviceIdentityHealth()
    return false
  } catch (err) {
    recordClientProofBlocked()
    const reason = err instanceof ClientProofError ? err.reason : 'identity_unavailable'
    logger.error(`生产 enforce 模式下设备身份密钥初始化失败，已阻止应用初始化: reason=${reason}`)
    renderBlockedPage(
      'identity-failed',
      IDENTITY_FAILED_TITLE,
      IDENTITY_FAILED_DESCRIPTION,
      IDENTITY_FAILED_DESCRIPTION_EN
    )
    return true
  }
}
