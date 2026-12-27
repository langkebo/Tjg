import { describe, expect, it, vi } from 'vitest'
import {
  isCryptoWasmUnsupportedError,
  supportsCryptoWasm,
  WASM_CRYPTO_PROBE,
  WASM_UNSUPPORTED_ERROR_PREFIX
} from '../wasmCapability'

describe('wasmCapability（D-46：旧 WebView 的 crypto wasm 特性探测）', () => {
  it('探针模块在现代 V8 上通过校验', () => {
    expect(WebAssembly.validate(WASM_CRYPTO_PROBE)).toBe(true)
    expect(supportsCryptoWasm()).toBe(true)
  })

  it('校验器拒绝探针时判定不支持（模拟缺失特性的旧 WebView）', () => {
    const validator = vi.fn().mockReturnValue(false)
    expect(supportsCryptoWasm(validator)).toBe(false)
    expect(validator).toHaveBeenCalledWith(WASM_CRYPTO_PROBE)
  })

  it('校验器抛错时按不支持处理', () => {
    expect(
      supportsCryptoWasm(() => {
        throw new Error('CompileError')
      })
    ).toBe(false)
  })

  it('识别 unsupported 错误串用于 UI 明确提示', () => {
    expect(isCryptoWasmUnsupportedError(`${WASM_UNSUPPORTED_ERROR_PREFIX}: need newer WebView`)).toBe(true)
    expect(isCryptoWasmUnsupportedError('other init failure')).toBe(false)
    expect(isCryptoWasmUnsupportedError(null)).toBe(false)
    expect(isCryptoWasmUnsupportedError(undefined)).toBe(false)
  })
})
