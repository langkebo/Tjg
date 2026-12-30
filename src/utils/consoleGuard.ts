/**
 * iOS WebKit/JSC 控制台参数守卫。
 *
 * matrix-js-sdk 默认将各命名空间 logger 设为 debug，sync 期间会通过
 * console.debug 传入大型对象/数组。iOS 模拟器 WebKit 在 ScriptArguments
 * 转换为字符串时会展开超长 rope 字符串，触发 JSC SIGBUS 崩溃（D-36）。
 * 这里在 iOS 运行时关闭 debug/log/trace 等高频详述通道，并把 info/warn/error
 * 参数收敛为有界字符串，避免原生控制台格式化巨型参数；同时保留原有错误诊断语义。
 */

type ConsoleMethod = 'debug' | 'log' | 'info' | 'warn' | 'error' | 'trace'

const SILENCED_METHODS: ConsoleMethod[] = ['debug', 'log', 'trace']
const FORWARDED_METHODS: ConsoleMethod[] = ['info', 'warn', 'error']

type ConsoleLike = Pick<Console, ConsoleMethod>

const CONSOLE_MAX_ARG_CHARS = 2000
const CONSOLE_MAX_TOTAL_CHARS = 6000
const CONSOLE_MAX_DEPTH = 3
const CONSOLE_MAX_ITEMS = 20
const GUARD_MARKER = '__tjgIosConsoleGuardInstalled'

function isIosRuntime(): boolean {
  if (import.meta.env.TAURI_ENV_PLATFORM === 'ios') return true
  const userAgent = globalThis.navigator?.userAgent ?? ''
  return /iPhone|iPad|iPod/i.test(userAgent)
}

function truncate(text: string, maxLength = CONSOLE_MAX_ARG_CHARS): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}...[truncated ${text.length} chars]` : text
}

function formatValue(value: unknown, depth: number, seen: WeakSet<object>): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'

  const valueType = typeof value
  if (valueType === 'string') return truncate(value as string)
  if (valueType === 'number' || valueType === 'boolean' || valueType === 'bigint') return String(value)
  if (valueType === 'symbol') return String(value)
  if (valueType === 'function') {
    const name = (value as { name?: unknown }).name
    return `[Function ${typeof name === 'string' && name.length > 0 ? truncate(name, 80) : 'anonymous'}]`
  }

  const objectValue = value as object
  if (seen.has(objectValue)) return '[Circular]'
  if (value instanceof Error) {
    return truncate(`${value.name}: ${value.message}${value.stack ? `\n${value.stack}` : ''}`)
  }
  if (value instanceof Date) {
    try {
      return value.toISOString()
    } catch {
      return '[Invalid Date]'
    }
  }
  if (depth >= CONSOLE_MAX_DEPTH) return Array.isArray(objectValue) ? '[Array]' : '[Object]'

  seen.add(objectValue)
  try {
    if (Array.isArray(objectValue)) {
      const items = objectValue.slice(0, CONSOLE_MAX_ITEMS).map((item) => formatValue(item, depth + 1, seen))
      if (objectValue.length > CONSOLE_MAX_ITEMS) items.push(`...(${objectValue.length - CONSOLE_MAX_ITEMS} more)`)
      return truncate(`[${items.join(', ')}]`)
    }

    if (objectValue instanceof Map) {
      const items = Array.from(objectValue.entries())
        .slice(0, CONSOLE_MAX_ITEMS)
        .map(([key, item]) => `${formatValue(key, depth + 1, seen)}=>${formatValue(item, depth + 1, seen)}`)
      return truncate(`Map(${objectValue.size}) {${items.join(', ')}}`)
    }

    if (objectValue instanceof Set) {
      const items = Array.from(objectValue.values())
        .slice(0, CONSOLE_MAX_ITEMS)
        .map((item) => formatValue(item, depth + 1, seen))
      return truncate(`Set(${objectValue.size}) {${items.join(', ')}}`)
    }

    const record = objectValue as Record<string, unknown>
    const keys = Object.keys(record).slice(0, CONSOLE_MAX_ITEMS)
    const entries: string[] = []
    for (const key of keys) {
      let propertyValue: unknown
      try {
        propertyValue = record[key]
      } catch {
        propertyValue = '[Unreadable]'
      }
      entries.push(`${truncate(key, 80)}: ${formatValue(propertyValue, depth + 1, seen)}`)
    }
    if (Object.keys(record).length > CONSOLE_MAX_ITEMS) {
      entries.push(`...(${Object.keys(record).length - CONSOLE_MAX_ITEMS} more)`)
    }
    return truncate(`{${entries.join(', ')}}`)
  } finally {
    seen.delete(objectValue)
  }
}

export function formatConsoleArgs(args: unknown[]): string[] {
  const formatted: string[] = []
  let totalLength = 0
  for (const arg of args) {
    const value = formatValue(arg, 0, new WeakSet<object>())
    const remaining = CONSOLE_MAX_TOTAL_CHARS - totalLength
    if (remaining <= 0) break
    const bounded = value.length > remaining ? truncate(value, remaining) : value
    formatted.push(bounded)
    totalLength += bounded.length + 1
  }
  return formatted
}

export function installIosConsoleGuard(target: ConsoleLike = console): void {
  if (!isIosRuntime()) return

  const guarded = target as ConsoleLike & { [GUARD_MARKER]?: boolean }
  if (guarded[GUARD_MARKER]) return

  for (const method of SILENCED_METHODS) {
    target[method] = () => {}
  }
  for (const method of FORWARDED_METHODS) {
    const original = target[method].bind(target)
    target[method] = (...args: unknown[]) => {
      original(...formatConsoleArgs(args))
    }
  }

  Object.defineProperty(guarded, GUARD_MARKER, { value: true, enumerable: false })
}
