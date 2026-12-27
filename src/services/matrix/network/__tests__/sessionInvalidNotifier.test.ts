import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MittEnum } from '@/enums/chat'

const { emitMock } = vi.hoisted(() => ({ emitMock: vi.fn() }))

vi.mock('@/composables/common/useMitt', () => ({
  useMitt: {
    emit: emitMock,
    on: vi.fn(),
    off: vi.fn()
  }
}))

vi.mock('@/utils/Logger', () => ({
  createLogger: () => ({
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn()
  })
}))

import {
  __resetSessionInvalidNotifierForTests,
  notifyClientProofSessionInvalid,
  notifySessionInvalid
} from '../sessionInvalidNotifier'

function unknownTokenResponse(): Response {
  return {
    status: 401,
    clone: () => ({ json: async () => ({ errcode: 'M_UNKNOWN_TOKEN' }) })
  } as unknown as Response
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('sessionInvalidNotifier', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetSessionInvalidNotifierForTests()
  })

  afterEach(() => {
    __resetSessionInvalidNotifierForTests()
  })

  it('does not let an unknown-token cooldown swallow a later revoked reason', async () => {
    const url = 'http://localhost:8008/_matrix/client/v3/sync'
    notifySessionInvalid(url, unknownTokenResponse(), 'token-1')
    await flushMicrotasks()
    expect(emitMock).toHaveBeenCalledTimes(1)
    expect(emitMock).toHaveBeenLastCalledWith(MittEnum.SESSION_AUTH_INVALID, { accessToken: 'token-1' })

    notifyClientProofSessionInvalid('M_CLIENT_REVOKED', 'token-1')
    expect(emitMock).toHaveBeenCalledTimes(2)
    expect(emitMock).toHaveBeenLastCalledWith(MittEnum.SESSION_AUTH_INVALID, {
      accessToken: 'token-1',
      reason: 'M_CLIENT_REVOKED'
    })
  })

  it('deduplicates concurrent unknown-token probes into a single broadcast', async () => {
    const url = 'http://localhost:8008/_matrix/client/v3/sync'
    notifySessionInvalid(url, unknownTokenResponse(), 'token-1')
    notifySessionInvalid(url, unknownTokenResponse(), 'token-1')
    await flushMicrotasks()
    expect(emitMock).toHaveBeenCalledTimes(1)
  })

  it('deduplicates the same client-proof reason but delivers a different reason', () => {
    notifyClientProofSessionInvalid('M_CLIENT_REVOKED', 'token-1')
    notifyClientProofSessionInvalid('M_CLIENT_REVOKED', 'token-1')
    expect(emitMock).toHaveBeenCalledTimes(1)

    notifyClientProofSessionInvalid('M_CLIENT_BINDING_MISMATCH', 'token-1')
    expect(emitMock).toHaveBeenCalledTimes(2)
    expect(emitMock).toHaveBeenLastCalledWith(MittEnum.SESSION_AUTH_INVALID, {
      accessToken: 'token-1',
      reason: 'M_CLIENT_BINDING_MISMATCH'
    })
  })
})
