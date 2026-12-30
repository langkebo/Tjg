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
    const info = vi.fn()
    const fakeConsole = {
      debug: vi.fn(),
      log: vi.fn(),
      info,
      warn: vi.fn(),
      error: vi.fn(),
      trace: vi.fn()
    }

    installIosConsoleGuard(fakeConsole)
    installIosConsoleGuard(fakeConsole)
    fakeConsole.info('prefix', ['a'.repeat(12000)])

    expect(info).toHaveBeenCalledTimes(1)
    const [first, second] = info.mock.calls[0] as [string, string]
    expect(first).toBe('prefix')
    expect(second.length).toBeLessThan(3000)
    expect(second).toContain('truncated')
  })

  it('suppresses verbose channels on iOS to avoid JSC console rope crash', () => {
    vi.stubEnv('TAURI_ENV_PLATFORM', 'ios')
    const debug = vi.fn()
    const log = vi.fn()
    const info = vi.fn()
    const trace = vi.fn()
    const fakeConsole = {
      debug,
      log,
      info,
      warn: vi.fn(),
      error: vi.fn(),
      trace
    }

    installIosConsoleGuard(fakeConsole)
    fakeConsole.debug('matrix', { huge: 'x'.repeat(12000) })
    fakeConsole.log('matrix', 'x'.repeat(12000))
    fakeConsole.trace('matrix', 'x'.repeat(12000))
    fakeConsole.info('sync', 'x'.repeat(12000))

    expect(debug).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
    expect(trace).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledTimes(1)
    expect((info.mock.calls[0] as [string, string])[1]).toContain('truncated')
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
