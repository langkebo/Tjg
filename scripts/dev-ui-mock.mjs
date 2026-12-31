#!/usr/bin/env node
/**
 * pnpm dev 的纯 UI mock 入口：不读取 .env.local 中的真实后端地址、不启用代理。
 *
 * 连接后端的开发/联调请使用 `pnpm td`（桌面）或 `pnpm dev:live`（浏览器 E2E）。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')
const MOCK_HOMESERVER_URL = 'http://127.0.0.1:9'

if (!existsSync(viteBin)) {
  console.error(`[dev:mock] 找不到 Vite 可执行文件：${viteBin}，请先执行 pnpm install`)
  process.exit(1)
}

const env = {
  ...process.env,
  VITE_HULA_ENV: 'dev-local',
  VITE_UI_MOCK: '1',
  VITE_HOMESERVER_URL: MOCK_HOMESERVER_URL,
  VITE_IDENTITY_SERVER_URL: '',
  VITE_CLIENT_PROOF_MODE: 'off',
  VITE_PROXY_TARGET: ''
}

const child = spawn(process.execPath, [viteBin, ...process.argv.slice(2)], {
  cwd: root,
  env,
  stdio: 'inherit'
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 0)
})
