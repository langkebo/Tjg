import { describe, expect, it } from 'vitest'
import { relaxedDevTlsTarget } from '../runtimeFetchNative'

describe('relaxedDevTlsTarget', () => {
  it('允许 debug 下回环与局域网私有地址的 HTTPS 调试入口', () => {
    expect(relaxedDevTlsTarget('https://127.0.0.1:9443/_matrix/client/versions', true)).toBe(true)
    expect(relaxedDevTlsTarget('https://localhost:9443/health', true)).toBe(true)
    expect(relaxedDevTlsTarget('https://10.168.1.231:9443/_matrix/client/versions', true)).toBe(true)
    expect(relaxedDevTlsTarget('https://192.168.1.20:9443/health', true)).toBe(true)
    expect(relaxedDevTlsTarget('https://172.16.0.8:9443/health', true)).toBe(true)
  })

  it('拒绝非 HTTPS 与公网地址，避免放大 debug 放宽范围', () => {
    expect(relaxedDevTlsTarget('http://127.0.0.1:9443/_matrix/client/versions', true)).toBe(false)
    expect(relaxedDevTlsTarget('https://8.8.8.8/_matrix/client/versions', true)).toBe(false)
    expect(relaxedDevTlsTarget('https://matrix.example.com/_matrix/client/versions', true)).toBe(false)
    expect(relaxedDevTlsTarget('https://127.0.0.1:9443/_matrix/client/versions', false)).toBe(false)
  })
})
