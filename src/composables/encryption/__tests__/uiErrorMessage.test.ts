import { describe, expect, it } from 'vitest'
import { toSafeUiErrorMessage } from '../uiErrorMessage'

describe('toSafeUiErrorMessage', () => {
  const fallback = '操作失败，请重试'

  it('keeps plain Chinese business messages', () => {
    expect(toSafeUiErrorMessage(new Error('安全短语不正确，请重新输入'), fallback)).toBe('安全短语不正确，请重新输入')
  })

  it('maps english invalid-password errors to the provided password message', () => {
    expect(toSafeUiErrorMessage(new Error('Invalid password'), fallback, '密码错误，请重新输入')).toBe(
      '密码错误，请重新输入'
    )
  })

  it('hides urls, json payloads, errcodes and stack details', () => {
    expect(
      toSafeUiErrorMessage(new Error('POST https://matrix.test/_matrix/client/v3/keys/upload failed: 500'), fallback)
    ).toBe(fallback)
    expect(toSafeUiErrorMessage(new Error('{"errcode":"M_UNKNOWN","error":"boom"}'), fallback)).toBe(fallback)
    expect(toSafeUiErrorMessage(new Error('M_FORBIDDEN: invalid'), fallback)).toBe(fallback)
    expect(toSafeUiErrorMessage(new Error('TypeError: fetch failed'), fallback)).toBe(fallback)
    expect(toSafeUiErrorMessage(new Error('    at uploadKeys (/app/index.js:1:2)'), fallback)).toBe(fallback)
  })

  it('falls back for empty or non-Chinese messages', () => {
    expect(toSafeUiErrorMessage(new Error(''), fallback)).toBe(fallback)
    expect(toSafeUiErrorMessage(new Error('network error'), fallback)).toBe(fallback)
    expect(toSafeUiErrorMessage(undefined, fallback)).toBe(fallback)
    expect(toSafeUiErrorMessage({ message: 'raw object' }, fallback)).toBe(fallback)
  })

  it('rejects overly long messages', () => {
    expect(toSafeUiErrorMessage(new Error('失败'.repeat(100)), fallback)).toBe(fallback)
  })
})
