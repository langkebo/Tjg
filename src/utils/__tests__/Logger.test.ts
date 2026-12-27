import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/plugin-log', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn()
}))

import type { LogLevel } from '../Logger'
import { configureLogger, createLogger, Logger, LogLevelPriority } from '../Logger'

describe('Logger', () => {
  describe('createLogger', () => {
    it('creates a logger with the given context', () => {
      const logger = createLogger('TestContext')
      expect(logger).toBeDefined()
    })
  })

  describe('LogLevelPriority', () => {
    it('has correct ordering', () => {
      expect(LogLevelPriority.trace).toBeLessThan(LogLevelPriority.debug)
      expect(LogLevelPriority.debug).toBeLessThan(LogLevelPriority.info)
      expect(LogLevelPriority.info).toBeLessThan(LogLevelPriority.warn)
      expect(LogLevelPriority.warn).toBeLessThan(LogLevelPriority.error)
      expect(LogLevelPriority.error).toBeLessThan(LogLevelPriority.off)
    })

    it('covers all levels', () => {
      const levels: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'off']
      for (const level of levels) {
        expect(LogLevelPriority[level]).toBeDefined()
      }
    })
  })

  describe('configureLogger', () => {
    it('sets global log level', () => {
      configureLogger({ level: 'error' })
      const logger = createLogger('Test')
      expect(logger).toBeDefined()
    })
  })

  describe('sanitize', () => {
    it('redacts access_token values in formatted output', () => {
      const result = Logger.sanitizeText('access_token=abcdefghijklmnop')
      expect(result).toContain('[REDACTED]')
      expect(result).not.toContain('abcdefghijklmnop')
    })

    it('redacts syt_ tokens', () => {
      const result = Logger.sanitizeText('token: syt_abcdefghijklmnop')
      expect(result).toContain('[REDACTED]')
      expect(result).not.toContain('abcdefghijklmnop')
    })

    it('redacts Bearer tokens', () => {
      const result = Logger.sanitizeText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.test')
      expect(result).toContain('[REDACTED]')
    })

    it('leaves short tokens alone', () => {
      const result = Logger.sanitizeText('short value abc')
      expect(result).toBe('short value abc')
    })

    it('does not alter messages without tokens', () => {
      const msg = 'Normal log message without any sensitive data'
      expect(Logger.sanitizeText(msg)).toBe(msg)
    })

    it('redacts proof / signature / verification / mfa / otp / captcha values', () => {
      const text = [
        'X-Tjg-Proof: proof-secret-payload',
        'proof=proof-secret-value',
        'signature=signature-secret-value',
        'verification_code=verification-secret-value',
        'mfa_code=mfa-secret-value',
        'otp=654321',
        'captcha=captcha-secret-value',
        'nonce=nonce-secret-value',
        'credential=credential-secret-value'
      ].join(' ')

      const result = Logger.sanitizeText(text)

      expect(result).toContain('[REDACTED]')
      for (const secret of [
        'proof-secret-payload',
        'proof-secret-value',
        'signature-secret-value',
        'verification-secret-value',
        'mfa-secret-value',
        '654321',
        'captcha-secret-value',
        'nonce-secret-value',
        'credential-secret-value'
      ]) {
        expect(result).not.toContain(secret)
      }
    })

    it('redacts sensitive keys (including proof/signature/nonce/otp/mfa/captcha/credential)', () => {
      const redacted = Logger.redactObject({
        token: 'syt_secret_token_value',
        password: 'secret_password_value',
        proof: 'proof-secret-value',
        signature: 'signature-secret-value',
        nonce: 'nonce-secret-value',
        otp: '654321',
        mfa_code: 'mfa-secret-value',
        captcha: 'captcha-secret-value',
        credential: 'credential-secret-value',
        action: 'login'
      }) as Record<string, unknown>

      expect(redacted.token).toBe('[REDACTED]')
      expect(redacted.password).toBe('[REDACTED]')
      expect(redacted.proof).toBe('[REDACTED]')
      expect(redacted.signature).toBe('[REDACTED]')
      expect(redacted.nonce).toBe('[REDACTED]')
      expect(redacted.otp).toBe('[REDACTED]')
      expect(redacted.mfa_code).toBe('[REDACTED]')
      expect(redacted.captcha).toBe('[REDACTED]')
      expect(redacted.credential).toBe('[REDACTED]')
      expect(redacted.action).toBe('login')
    })
  })

  describe('console 路径脱敏（writeConsole 与 formatMessage 共用规则）', () => {
    const SECRETS = [
      'syt_console_secret_token',
      'console-secret-password',
      'console-secret-proof',
      'console-secret-signature',
      'console-secret-otp',
      'console-secret-mfa',
      'console-secret-captcha'
    ]

    beforeEach(() => {
      Logger.setGlobalLevel('info')
      Logger.setDedupEnabled(false)
      Logger.setThrottleEnabled(false)
    })

    afterEach(() => {
      vi.restoreAllMocks()
      Logger.setDedupEnabled(true)
      Logger.setThrottleEnabled(true)
    })

    it('对象参数输出不含敏感值', () => {
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
      const logger = createLogger('ConsoleRedactionObject')
      logger.setLevel('info')

      logger.info('auth payload', {
        token: SECRETS[0],
        password: SECRETS[1],
        proof: SECRETS[2],
        signature: SECRETS[3],
        otp: SECRETS[4],
        mfa_code: SECRETS[5],
        captcha: SECRETS[6]
      })

      const output = infoSpy.mock.calls
        .flat()
        .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
        .join(' ')

      expect(output).toContain('[REDACTED]')
      for (const secret of SECRETS) {
        expect(output).not.toContain(secret)
      }
    })

    it('字符串消息与字符串参数输出不含敏感值', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const logger = createLogger('ConsoleRedactionString')
      logger.setLevel('info')

      logger.warn(
        `login failed token=${SECRETS[0]} password=${SECRETS[1]} proof=${SECRETS[2]} signature=${SECRETS[3]}`,
        `otp=${SECRETS[4]} mfa_code=${SECRETS[5]} captcha=${SECRETS[6]} X-Tjg-Proof: ${SECRETS[2]}`
      )

      const output = warnSpy.mock.calls
        .flat()
        .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
        .join(' ')

      expect(output).toContain('[REDACTED]')
      for (const secret of SECRETS) {
        expect(output).not.toContain(secret)
      }
    })
  })

  describe('参数格式化（错误对象不得退化成 {}）', () => {
    /**
     * 取私有 `formatMessage` 的输出（与上面的 `sanitize` 用例同法：该方法是私有的，
     * 但确实挂在原型上）。刻意绕过 `shouldLog`/去重，保证断言确定性。
     */
    function format(level: LogLevel, message: string, ...args: unknown[]): string {
      const logger = createLogger('FormatProbe')
      const proto = Object.getPrototypeOf(logger) as {
        formatMessage: (level: LogLevel, message: string, ...args: unknown[]) => string
      }
      return proto.formatMessage.call(logger, level, message, ...args)
    }

    it('Error 参数保留 message（不再只剩 {}）', () => {
      const text = format('warn', '读取服务端邀请策略失败', new Error('invite policy read failed'))
      expect(text).toContain('invite policy read failed')
      expect(text).not.toMatch(/: \{\}$/)
    })

    it('保留 SDK 的 errorCode / statusCode（排障的关键事实）', () => {
      const error = Object.assign(new Error('url not allowed on the configured scope'), {
        name: 'ApiError',
        errorCode: 'M_FORBIDDEN',
        statusCode: 403
      })

      const text = format('warn', 'Admin API 探测失败', error)

      expect(text).toContain('M_FORBIDDEN')
      expect(text).toContain('403')
      expect(text).toContain('ApiError')
    })

    it('展开 cause 链', () => {
      const inner = Object.assign(new Error('inner-cause'), { errorCode: 'M_UNKNOWN' })
      const text = format('warn', 'outer', new Error('outer-msg', { cause: inner }))
      expect(text).toContain('outer-msg')
      expect(text).toContain('inner-cause')
      expect(text).toContain('M_UNKNOWN')
    })

    it('Error 分支不得绕过脱敏（消息里的 token 仍被 REDACTED）', () => {
      const text = format('warn', 'login failed', new Error('bad credential access_token=syt_abcdefghijklmnop'))
      expect(text).toContain('[REDACTED]')
      expect(text).not.toContain('syt_abcdefghijklmnop')
    })

    it('循环引用参数不抛错（日志调用不得污染调用点）', () => {
      const circular: Record<string, unknown> = { kind: 'circular' }
      circular.self = circular
      expect(() => format('warn', 'circular arg', circular)).not.toThrow()
    })

    it('嵌套在对象里的 Error 同样被展开', () => {
      const text = format('warn', 'nested', {
        op: 'sync',
        err: Object.assign(new Error('nested-boom'), { errorCode: 'M_X' })
      })
      expect(text).toContain('nested-boom')
      expect(text).toContain('M_X')
    })
  })

  describe('level filtering', () => {
    it('setLevel returns this for chaining', () => {
      const logger = createLogger('Chain')
      const result = logger.setLevel('warn')
      expect(result).toBe(logger)
    })

    it('getLevel returns current level', () => {
      const logger = createLogger('Level')
      logger.setLevel('error')
      expect(logger.getLevel()).toBe('error')
    })
  })

  describe('child logger', () => {
    it('creates a child with combined context', () => {
      const parent = createLogger('Parent')
      const child = parent.child('Child')
      expect(child).toBeDefined()
    })
  })

  describe('log methods exist', () => {
    it('has all standard log methods', () => {
      const logger = createLogger('Methods')
      expect(typeof logger.trace).toBe('function')
      expect(typeof logger.debug).toBe('function')
      expect(typeof logger.info).toBe('function')
      expect(typeof logger.warn).toBe('function')
      expect(typeof logger.error).toBe('function')
      expect(typeof logger.log).toBe('function')
    })

    it('has utility methods', () => {
      const logger = createLogger('Util')
      expect(typeof logger.time).toBe('function')
      expect(typeof logger.timeEnd).toBe('function')
      expect(typeof logger.group).toBe('function')
      expect(typeof logger.groupEnd).toBe('function')
      expect(typeof logger.table).toBe('function')
    })
  })

  describe('deduplication', () => {
    it('should not crash on repeated identical messages', () => {
      const logger = createLogger('DedupTest')
      logger.setLevel('info')
      for (let i = 0; i < 100; i++) {
        expect(() => logger.info('repeated message')).not.toThrow()
      }
    })

    it('should not crash on repeated error messages', () => {
      const logger = createLogger('DedupTest')
      logger.setLevel('error')
      for (let i = 0; i < 100; i++) {
        expect(() => logger.error('repeated error')).not.toThrow()
      }
    })
  })

  describe('长字符串与对象截断（避免 iOS JSC rope 崩溃）', () => {
    function getCtor() {
      return Object.getPrototypeOf(createLogger('Truncate')).constructor
    }

    it('truncates long string console args', () => {
      const ctor = getCtor()
      const safe = ctor.toConsoleSafeValue as (value: unknown) => unknown
      expect(safe('x'.repeat(5000))).toBe('[omitted long string: 5000 chars]')
      expect(safe('short')).toBe('short')
    })

    it('serializes and truncates long object console args', () => {
      const ctor = getCtor()
      const safe = ctor.toConsoleSafeValue as (value: unknown) => unknown
      const result = safe({ payload: 'y'.repeat(5000) })
      expect(typeof result).toBe('string')
      expect(result).toMatch(/^\[omitted long value: \d+ chars\]$/)
    })

    it('bounds formatted message length', () => {
      const logger = createLogger('Truncate')
      const formatted = (
        logger as unknown as { formatMessage: (level: LogLevel, message: string, ...args: unknown[]) => string }
      ).formatMessage('info', `head-${'m'.repeat(10000)}-tail`)
      expect(formatted.length).toBeLessThanOrEqual(12000 + 200)
      expect(formatted).toContain('[truncated')
    })
  })
})
