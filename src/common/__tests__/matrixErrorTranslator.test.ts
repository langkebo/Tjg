import { describe, expect, it } from 'vitest'
import { formatMatrixError } from '../matrixErrorTranslator'

describe('matrixErrorTranslator', () => {
  it('formats errors with structured errcode and detail', () => {
    const err = Object.assign(new Error('forbidden by policy'), { errcode: 'M_FORBIDDEN' })
    expect(formatMatrixError(err)).toBe('M_FORBIDDEN: forbidden by policy')
  })

  it('prefers data.error over message as detail', () => {
    const err = Object.assign(new Error('raw'), {
      errcode: 'M_FORBIDDEN',
      data: { error: 'burn_after_read_requires_private_room' }
    })
    expect(formatMatrixError(err)).toBe('M_FORBIDDEN: burn_after_read_requires_private_room')
  })

  it('formats plain errors, objects and strings', () => {
    expect(formatMatrixError(new Error('boom'))).toBe('boom')
    expect(formatMatrixError({ errorCode: 'FRIEND_ALREADY_EXISTS' })).toBe('FRIEND_ALREADY_EXISTS')
    expect(formatMatrixError({ message: 'plain' })).toBe('plain')
    expect(formatMatrixError('text')).toBe('text')
    expect(formatMatrixError(null)).toBe('unknown error')
  })

  it('no longer exposes the deprecated translation helpers', async () => {
    const mod: Record<string, unknown> = await import('../matrixErrorTranslator')
    expect(Object.keys(mod)).toEqual(['formatMatrixError'])
  })
})
