import { describe, expect, it } from 'vitest'
import { toAppError } from '@/common/errors'
import * as matrixErrorTranslator from '@/common/matrixErrorTranslator'
import fixture from '../../../tests/fixtures/backend-matrix-errors.json'

interface BackendMatrixErrorEntry {
  errcode: string
  httpStatus: number
  category: string
  kind: string
  recoverable?: boolean
  retryable: boolean
  i18nKey: string
  note?: string
}

const contract = fixture as { version: number; errors: BackendMatrixErrorEntry[] }

function makeBackendError(errcode: string, httpStatus: number): Error {
  return Object.assign(new Error(`${errcode} rejected by backend`), { errcode, httpStatus })
}

describe('backend Matrix errcode contract', () => {
  it('fixture exposes the backend contract rows with required fields', () => {
    expect(contract.version).toBe(1)
    expect(contract.errors.length).toBeGreaterThan(0)
    for (const entry of contract.errors) {
      expect(typeof entry.errcode).toBe('string')
      expect(typeof entry.httpStatus).toBe('number')
      expect(typeof entry.category).toBe('string')
      expect(typeof entry.retryable).toBe('boolean')
      expect(entry.i18nKey).toMatch(/^error\.matrix\./)
    }
  })

  it.each(contract.errors.map((entry) => [entry.errcode, entry] as const))(
    'maps %s through the single-track contract',
    (errcode, expected) => {
      const result = toAppError(makeBackendError(errcode, expected.httpStatus))

      expect(result.errcode).toBe(errcode)
      expect(result.httpStatus).toBe(expected.httpStatus)
      expect(result.category).toBe(expected.category)
      expect(result.kind).toBe(expected.kind)
      expect(result.retryable).toBe(expected.retryable)
      expect(result.i18nKey).toBe(expected.i18nKey)
      if (expected.recoverable !== undefined) {
        expect('recoverable' in result ? result.recoverable : undefined).toBe(expected.recoverable)
      }
    }
  )

  it('classifies client proof errors as retryable client_proof', () => {
    for (const errcode of ['M_CLIENT_PROOF_REQUIRED', 'M_CLIENT_PROOF_INVALID', 'M_CLIENT_PROOF_REPLAY']) {
      const result = toAppError(makeBackendError(errcode, 401))
      expect(result.category).toBe('client_proof')
      expect(result.retryable).toBe(true)
      expect(result.i18nKey).toMatch(/^error\.matrix\.client_proof_/)
    }
  })

  it('classifies ORIGIN violations as auth non-retryable origin errors', () => {
    const result = toAppError(makeBackendError('M_CLIENT_FORBIDDEN', 403))
    expect(result.category).toBe('origin')
    expect(result.retryable).toBe(false)
    expect(result.i18nKey).toBe('error.matrix.client_forbidden')
  })

  it('classifies INSTALLATION errors as installation category', () => {
    for (const [errcode, i18nKey] of [
      ['M_CLIENT_REVOKED', 'error.matrix.client_revoked'],
      ['M_CLIENT_ATTESTATION_REQUIRED', 'error.matrix.client_attestation_required'],
      ['M_CLIENT_BINDING_MISMATCH', 'error.matrix.client_binding_mismatch']
    ] as const) {
      const result = toAppError(makeBackendError(errcode, 403))
      expect(result.category).toBe('installation')
      expect(result.retryable).toBe(false)
      expect(result.i18nKey).toBe(i18nKey)
    }
  })

  it('maps bare HTTP 429 to rate_limit retryable', () => {
    const result = toAppError(Object.assign(new Error('too many requests'), { httpStatus: 429 }))
    expect(result.category).toBe('rate_limit')
    expect(result.retryable).toBe(true)
    expect(result.errcode).toBeUndefined()
    expect(result.i18nKey).toBe('error.matrix.rate_limited')
  })

  it.each([500, 502, 503, 504])('maps bare HTTP %s to server retryable', (status) => {
    const result = toAppError(Object.assign(new Error('upstream failed'), { httpStatus: status }))
    expect(result.category).toBe('server')
    expect(result.retryable).toBe(true)
    expect(result.i18nKey).toBe('error.matrix.server_unavailable')
  })

  it('falls back to error.matrix.unknown while retaining the original errcode', () => {
    const result = toAppError(makeBackendError('M_TOTALLY_MAKE_BELIEVE', 418))
    expect(result.category).toBe('unknown')
    expect(result.retryable).toBe(false)
    expect(result.i18nKey).toBe('error.matrix.unknown')
    expect(result.errcode).toBe('M_TOTALLY_MAKE_BELIEVE')
    expect(result.httpStatus).toBe(418)
  })

  it('falls back to error.matrix.unknown for prototype-chain errcode values', () => {
    const result = toAppError(Object.assign(new Error('opaque'), { errcode: 'constructor' }))
    expect(result.category).toBe('unknown')
    expect(result.retryable).toBe(false)
    expect(result.i18nKey).toBe('error.matrix.unknown')
    expect(result.errcode).toBe('constructor')
  })

  it('M_UNKNOWN without HTTP status falls back to unknown with errcode preserved', () => {
    const result = toAppError(Object.assign(new Error('opaque failure'), { errcode: 'M_UNKNOWN' }))
    expect(result.category).toBe('unknown')
    expect(result.retryable).toBe(false)
    expect(result.i18nKey).toBe('error.matrix.unknown')
    expect(result.errcode).toBe('M_UNKNOWN')
  })

  it('M_UNKNOWN + 5xx stays retryable server error', () => {
    const result = toAppError(makeBackendError('M_UNKNOWN', 503))
    expect(result.category).toBe('server')
    expect(result.retryable).toBe(true)
    expect(result.i18nKey).toBe('error.matrix.server_unavailable')
  })

  it('does not classify from plain message text without structured errcode', () => {
    const result = toAppError(new Error('M_FORBIDDEN: permission denied'))
    expect(result.errcode).toBeUndefined()
    expect(result.category).toBe('unknown')
    expect(result.i18nKey).toBe('error.matrix.unknown')
  })

  it('keeps login context mapping of M_FORBIDDEN to invalid credentials', () => {
    const result = toAppError(makeBackendError('M_FORBIDDEN', 403), { context: 'login' })
    expect(result.category).toBe('auth')
    expect(result.errcode).toBe('M_FORBIDDEN')
    expect(result.i18nKey).toBe('error.matrix.invalid_credentials')
  })

  it('does not retain the deprecated dual-track translator exports', () => {
    expect('translateMatrixError' in matrixErrorTranslator).toBe(false)
    expect('isRecoverableError' in matrixErrorTranslator).toBe(false)
    expect('getErrorAction' in matrixErrorTranslator).toBe(false)
    expect('resolveBurnAfterReadErrorI18nKey' in matrixErrorTranslator).toBe(false)
  })
})
