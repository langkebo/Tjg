/**
 * 备份创建/删除共用的 UIA（用户交互式认证）辅助函数。
 */
import { getMatrixClient } from '@/services/matrix/matrixClientAccessor'
import type { MatrixAuthData } from '@/types/matrix-extensions'

export interface UiaChallenge {
  session?: string
}

/**
 * 判断是否为 UIA 挑战错误，返回其中的 session。
 *
 * SDK 的 `UIAError`（密钥备份创建/删除、rust-crypto `resetKeyBackup`）会带上
 * `data.session` 与 `data.flows`；部分包装错误只保留 `data.flows`。
 */
export function extractUiaChallenge(error: unknown): UiaChallenge | null {
  if (!error || typeof error !== 'object') return null
  const candidate = error as { name?: string; data?: { session?: string; flows?: unknown } }
  if (candidate.name !== 'UIAError' && candidate.data?.flows === undefined) return null
  const session = candidate.data?.session
  return session ? { session } : {}
}

/**
 * UIA 密码重试失败时展示的文案 key：仍为 UIA 挑战说明密码错误，否则用通用失败文案。
 */
export function uiaPasswordErrorKey(error: unknown, fallbackKey: string): string {
  return extractUiaChallenge(error) ? 'setting.sessions.password_incorrect' : fallbackKey
}

/** 用用户输入的密码构造 UIA authData（附带当前用户与 session） */
export function buildPasswordAuthData(password: string, session?: string): MatrixAuthData {
  const userId = getMatrixClient()?.getUserId?.() ?? null
  const auth: MatrixAuthData = { type: 'm.login.password', password }
  if (session) auth.session = session
  if (userId) {
    auth.user = userId
    auth.identifier = { type: 'm.id.user', user: userId }
  }
  return auth
}

/**
 * 用已有密码执行受 UIA 保护的操作：首次不带 authData，遇到 UIA 挑战后
 * 自动带上密码与 session 重试一次；非 UIA 错误或重试失败原样抛出。
 */
export async function runWithUiaPassword<T>(
  password: string,
  run: (authData?: MatrixAuthData) => Promise<T>
): Promise<T> {
  try {
    return await run()
  } catch (err) {
    const challenge = extractUiaChallenge(err)
    if (!challenge) throw err
    return await run(buildPasswordAuthData(password, challenge.session))
  }
}
