import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cspNoncePlugin } from '~/build/plugins/vite-plugin-csp-nonce'

const root = resolve(__dirname, '../..')

const extractScriptSrc = (csp: string): string => {
  const match = /script-src\s+([^;]+)/.exec(csp)
  expect(match, `CSP 缺少 script-src: ${csp}`).toBeTruthy()
  return match?.[1] ?? ''
}

describe('Android 旧 WebView CSP 兼容（D-45）', () => {
  const indexHtml = readFileSync(resolve(root, 'index.html'), 'utf8')
  const androidConfig = JSON.parse(readFileSync(resolve(root, 'src-tauri/tauri.android.conf.json'), 'utf8')) as {
    app: { security: { csp: string; devCsp: string } }
  }

  it('index.html meta CSP 同时保留 wasm-unsafe-eval 与 unsafe-eval', () => {
    const match = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(indexHtml)
    expect(match).toBeTruthy()
    const scriptSrc = extractScriptSrc(match?.[1] ?? '')
    // 新 WebView 认 wasm-unsafe-eval；旧 WebView(<97) 只认 unsafe-eval 才能启用 wasm
    expect(scriptSrc).toContain("'wasm-unsafe-eval'")
    expect(scriptSrc).toContain("'unsafe-eval'")
  })

  it('tauri.android.conf.json 的 csp 与 devCsp 都包含旧 WebView wasm 兜底', () => {
    for (const csp of [androidConfig.app.security.csp, androidConfig.app.security.devCsp]) {
      const scriptSrc = extractScriptSrc(csp)
      expect(scriptSrc).toContain("'wasm-unsafe-eval'")
      expect(scriptSrc).toContain("'unsafe-eval'")
    }
  })

  it('构建期 csp-nonce 插件只替换 unsafe-inline，不会剔除 wasm 相关关键字', () => {
    const plugin = cspNoncePlugin()
    const configResolved = plugin.configResolved as (config: unknown) => void
    configResolved({ command: 'build' })
    const hook = plugin.transformIndexHtml as {
      handler: (html: string) => string
    }
    const output = hook.handler(indexHtml)
    const match = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(output)
    const scriptSrc = extractScriptSrc(match?.[1] ?? '')
    expect(scriptSrc).toContain("'wasm-unsafe-eval'")
    expect(scriptSrc).toContain("'unsafe-eval'")
    expect(scriptSrc).toContain("'nonce-")
    expect(scriptSrc).not.toContain("'unsafe-inline'")
  })
})
