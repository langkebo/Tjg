/**
 * matrix-sdk-crypto-wasm 需要的 WebAssembly 能力探针（D-46）。
 *
 * 项目 vendored 的 crypto wasm 已关闭 reference-types（解决 Android WebView 91 不支持
 * externref，并消除 iOS 模拟器 WebContent 在 externref 表写入时的 PAC_EXCEPTION 崩溃栈；
 * 残余 JSC 崩溃见 D-36 记录），但仍依赖 bulk-memory、multivalue、
 * nontrapping-fptoint、sign-ext 等特性。初始化前用 `WebAssembly.validate` 探测
 * 这些特性即可在极旧 WebView 上提前给出明确原因，避免无意义地清理旧 crypto store 并重试。
 */

/** 覆盖 crypto wasm 所需特性的最小 wasm 模块（memory.copy / i32.trunc_sat / i32.extend8_s / 多值返回） */
export const WASM_CRYPTO_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0d, 0x02, 0x60, 0x00, 0x02, 0x7f, 0x7f, 0x60, 0x02, 0x7f,
  0x7d, 0x02, 0x7f, 0x7f, 0x03, 0x02, 0x01, 0x01, 0x05, 0x04, 0x01, 0x01, 0x01, 0x01, 0x06, 0x06, 0x01, 0x7f, 0x01,
  0x41, 0x00, 0x0b, 0x07, 0x09, 0x01, 0x05, 0x70, 0x72, 0x6f, 0x62, 0x65, 0x00, 0x00, 0x0a, 0x25, 0x01, 0x23, 0x01,
  0x01, 0x7f, 0x41, 0x00, 0x41, 0x00, 0x41, 0x04, 0xfc, 0x0a, 0x00, 0x00, 0x20, 0x01, 0xfc, 0x00, 0x20, 0x00, 0xc0,
  0x6a, 0x21, 0x02, 0x20, 0x00, 0x24, 0x00, 0x20, 0x02, 0x20, 0x00, 0x41, 0x01, 0x6a, 0x0b
])

/** 错误串前缀：供日志与 UI 区分「环境能力不足」与普通初始化失败 */
export const WASM_UNSUPPORTED_ERROR_PREFIX = 'wasm-features-unsupported'

export const WASM_UNSUPPORTED_ERROR_MESSAGE = `${WASM_UNSUPPORTED_ERROR_PREFIX}: 当前系统 WebView 不支持端到端加密所需的 WebAssembly 特性，请升级 Android System WebView 后重试`

/** 探测当前 JS 引擎是否支持 crypto wasm 所需特性；可注入校验器便于测试。 */
export function supportsCryptoWasm(validator?: (bytes: BufferSource) => boolean): boolean {
  const validate =
    validator ??
    (typeof WebAssembly !== 'undefined' && typeof WebAssembly.validate === 'function'
      ? WebAssembly.validate.bind(WebAssembly)
      : null)
  if (!validate) return false
  try {
    return validate(WASM_CRYPTO_PROBE)
  } catch {
    return false
  }
}

/** 判断 crypto 初始化错误是否由 WebView 缺少 wasm 能力导致，用于 UI 给出升级提示。 */
export function isCryptoWasmUnsupportedError(error: string | null | undefined): boolean {
  return typeof error === 'string' && error.startsWith(WASM_UNSUPPORTED_ERROR_PREFIX)
}
