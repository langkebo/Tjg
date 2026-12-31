#!/usr/bin/env node
/**
 * Validate a build-time public client access config (`public-config.json`)
 * and write it into bundled resources for release packaging.
 *
 * Only public data is allowed here. Never pass private keys, tokens or
 * passwords through this file or its source environment variable.
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

const DEFAULT_TARGET = path.join('src-tauri', 'resources', 'public-config.json')

function parseArgs(argv) {
  const args = { source: null, target: DEFAULT_TARGET }
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item === '--source') {
      args.source = argv[i + 1] ?? null
      i += 1
    } else if (item === '--target') {
      args.target = argv[i + 1] ?? DEFAULT_TARGET
      i += 1
    }
  }
  return args
}

function normalizeHex(value) {
  return String(value)
    .replace(/[\s:]/g, '')
    .toLowerCase()
}

function validatePublicConfig(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('public-config.json 必须是 JSON 对象')
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`public-config.json schemaVersion 不受支持：${parsed.schemaVersion}`)
  }
  const environment = typeof parsed.environment === 'string' ? parsed.environment.trim().toLowerCase() : ''
  if (!environment) {
    throw new Error('public-config.json 缺少 environment')
  }
  const mode = typeof parsed.clientProofMode === 'string' ? parsed.clientProofMode.trim().toLowerCase() : ''
  if (mode && !['off', 'audit', 'enforce'].includes(mode)) {
    throw new Error(`public-config.json clientProofMode 非法：${mode}`)
  }
  if (environment === 'prod' && mode !== 'enforce') {
    throw new Error('prod 环境的 public-config.json 必须设置 clientProofMode=enforce')
  }
  const mtls = parsed.mtls
  if (!mtls || typeof mtls !== 'object') {
    throw new Error('public-config.json 缺少 mtls 配置')
  }
  const credentialId = typeof mtls.credentialId === 'string' ? mtls.credentialId.trim() : ''
  if (!credentialId || /\s/.test(credentialId)) {
    throw new Error('public-config.json 缺少合法 mtls.credentialId')
  }
  const certSha256 = normalizeHex(mtls.certSha256)
  if (!/^[0-9a-f]{64}$/.test(certSha256)) {
    throw new Error('public-config.json mtls.certSha256 必须是 64 位十六进制 SHA-256')
  }
  const hosts = Array.isArray(mtls.allowedHosts)
    ? mtls.allowedHosts.map((host) => (typeof host === 'string' ? host.trim().toLowerCase() : ''))
    : []
  if (hosts.length === 0 || hosts.some((host) => !host || /[/@?#\s]/.test(host))) {
    throw new Error('public-config.json mtls.allowedHosts 必须是非空合法主机列表')
  }
  const privateKeyMarker = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')
  if (JSON.stringify(parsed).includes(privateKeyMarker)) {
    throw new Error('public-config.json 禁止包含私钥内容')
  }
  return { environment, credentialId, certSha256, hosts }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  let raw
  if (args.source) {
    if (!existsSync(args.source)) {
      throw new Error(`找不到 public-config 源文件：${args.source}`)
    }
    raw = await readFile(args.source, 'utf8')
  } else {
    raw = process.env.CLIENT_PUBLIC_CONFIG_JSON ?? ''
  }
  if (!raw.trim()) {
    throw new Error('缺少 public-config.json：请通过 --source 或 CLIENT_PUBLIC_CONFIG_JSON 提供')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`public-config.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  const config = validatePublicConfig(parsed)

  await mkdir(path.dirname(args.target), { recursive: true })
  await writeFile(args.target, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
  await chmod(args.target, 0o600)
  console.log(
    `已写入 public-config.json：${args.target}（environment=${config.environment}，credentialId=${config.credentialId}，certSha256=${config.certSha256}）`
  )
}

main().catch((error) => {
  console.error(`[prepare-public-config] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
