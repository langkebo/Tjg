import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatConsoleArgs, installIosConsoleGuard } from '@/utils/consoleGuard'

describe('consoleGuard', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('bounds huge arrays and strings before handing them to console', () => {
    const hugeString = 'x'.repeat(12000)
    const hugeArray = Array.from({ length: 500 }, (_, index) => ({ index, value: hugeString }))
    const formatted = formatConsoleArgs([hugeString, hugeArray, { nested: { deep: { deeper: hugeArray } } }])

    expect(formatted.length).toBeGreaterThan(0)
    expect(formatted.join(' ').length).toBeLessThanOrEqual(7000)
    expect(formatted[0]).toContain('truncated')
    expect(formatted[1]).toContain('truncated')
  })

  it('handles circular objects and getters that throw', () => {
    const circular: Record<string, unknown> = { name: 'root' }
    circular.self = circular
    const withThrowingGetter = Object.defineProperty({}, 'broken', {
      enumerable: true,
      get: () => {
        throw new Error('boom')
      }
    })
    const formatted = formatConsoleArgs([circular, withThrowingGetter])

    expect(formatted[0]).toContain('[Circular]')
    expect(formatted[1]).toContain('[Unreadable]')
  })

  it('installs once on iOS and forwards bounded arguments', () => {
    vi.stubEnv('TAURI_ENV_PLATFORM', 'ios')
    const debug = vi.fn()
    const fakeConsole = {
      debug,
      log: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      trace: vi.fn()
    }

    installIosConsoleGuard(fakeConsole)
    installIosConsoleGuard(fakeConsole)
    fakeConsole.debug('prefix', ['a'.repeat(12000)])

    expect(debug).toHaveBeenCalledTimes(1)
    const [first, second] = debug.mock.calls[0] as [string, string]
    expect(first).toBe('prefix')
    expect(second.length).toBeLessThan(3000)
    expect(second).toContain('truncated')
  })

  it('is a no-op outside iOS', () => {
    vi.stubEnv('TAURI_ENV_PLATFORM', 'android')
    const debug = vi.fn()
    const fakeConsole = {
      debug,
      log: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      trace: vi.fn()
    }

    installIosConsoleGuard(fakeConsole)
    const marker = Object.getOwnPropertyDescriptor(fakeConsole, '__tjgIosConsoleGuardInstalled')
    expect(marker).toBeUndefined()
  })
})
