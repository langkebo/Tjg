export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'off'

export const LogLevelPriority: Record<LogLevel, number> = {
  off: 100,
  error: 4,
  warn: 3,
  info: 2,
  debug: 1,
  trace: 0
}

export const DEDUP_WINDOW_MS = 5000
export const DEDUP_WINDOW_ERROR_MS = 30000
export const DEDUP_CACHE_SIZE = 200
export const THROTTLE_BURST = 5
export const THROTTLE_INTERVAL_MS = 1000

export interface DedupEntry {
  hash: string
  time: number
  count: number
}

export interface ThrottleTracker {
  count: number
  windowStart: number
}

export const CONSOLE_STYLES: Record<string, string> = {
  trace: 'color: #888',
  debug: 'color: #4a9eff',
  info: 'color: #00c853',
  warn: 'color: #ff9800; font-weight: bold',
  error: 'color: #f44336; font-weight: bold'
}

let envLogLevel: LogLevel | null = null

function resolveEnvLogLevel(): LogLevel {
  if (envLogLevel !== null) return envLogLevel

  try {
    if (typeof import.meta !== 'undefined' && import.meta.env) {
      const env = import.meta.env.VITE_LOG_LEVEL as string | undefined
      if (env) {
        const lower = env.toLowerCase()
        if (['trace', 'debug', 'info', 'warn', 'error', 'off'].includes(lower)) {
          envLogLevel = lower as LogLevel
          return envLogLevel
        }
      }
    }
  } catch {
    /* import.meta.env 不可用（非 Vite 运行时）时静默回退，避免日志设施记录自身初始化失败 */
  }

  envLogLevel = 'info'
  return envLogLevel
}

export function resolveDefaultLevel(): LogLevel {
  const env = resolveEnvLogLevel()
  if (env !== 'info') return env

  try {
    if (typeof import.meta !== 'undefined' && import.meta.env?.PROD) {
      return 'warn'
    }
  } catch {
    // 探测 PROD 标记失败时按 info 处理，避免递归调用日志
  }

  return 'info'
}
