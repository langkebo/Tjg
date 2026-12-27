import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMitt } from '@/composables/common/useMitt'
import { MittEnum } from '@/enums'
import { registerClientProofRejectedHandler } from '../clientProofRejectedHandler'

const warningMock = vi.fn()

describe('registerClientProofRejectedHandler', () => {
  beforeAll(() => {
    registerClientProofRejectedHandler()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('window', {
      $message: { warning: warningMock }
    } as unknown as Window)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows an explicit upgrade prompt for M_CLIENT_ATTESTATION_REQUIRED', () => {
    useMitt.emit(MittEnum.CLIENT_PROOF_REJECTED, {
      errcode: 'M_CLIENT_ATTESTATION_REQUIRED',
      url: 'http://localhost:8008/_matrix/client/v3/sync'
    })

    expect(warningMock).toHaveBeenCalledTimes(1)
    expect(warningMock).toHaveBeenCalledWith('需要更新客户端后才能继续使用')
  })

  it('shows an unsupported-environment prompt for M_CLIENT_FORBIDDEN', () => {
    useMitt.emit(MittEnum.CLIENT_PROOF_REJECTED, {
      errcode: 'M_CLIENT_FORBIDDEN',
      url: 'http://localhost:8008/_matrix/client/v3/sync'
    })

    expect(warningMock).toHaveBeenCalledTimes(1)
    expect(warningMock).toHaveBeenCalledWith('仅支持官方桌面端或移动端访问')
  })
})
