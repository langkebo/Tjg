#!/usr/bin/env node
/**
 * 准备 dev-local 固定 mTLS 开发凭证（仅开发联调用，不得用于生产）。
 *
 * 输入来自团队受控分发的固定开发凭证包（默认 ~/.config/tjg/dev-secrets/dev-local）：
 *   - client-tjg.pem / client-tjg.key
 *   - public-config.json（必需，提供 credentialId/certSha256/allowedHosts 等公开配置）
 *
 * 行为：
 *   - 只校验/复制固定凭证，绝不生成新证书或随机密钥；
 *   - 导入到 Tauri 应用数据目录，使 `pnpm td` 启动后原生层可直接加载；
 *   - 幂等：目标一致时不重写；不一致时覆盖并打印公开指纹。
 *
 * 生产环境应通过原生命令 import_client_mtls_identity 导入系统钥匙串，而不是使用本脚本。
 */
import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const BUNDLE_ID = 'com.tjg.pc'
const CERT_NAME = 'client-tjg.pem'
const KEY_NAME = 'client-tjg.key'
const PUBLIC_CONFIG_NAME = 'public-config.json'

function parseArgs(argv) {
  const args = { source: null, force: false, removeSource: false }
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item === '--source') {
      args.source = argv[i + 1] ?? null
      i += 1
    } else if (item === '--force') {
      args.force = true
    } else if (item === '--remove-source') {
      args.removeSource = true
    }
  }
  return args
}

function appDataDir() {
  if (process.platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', BUNDLE_ID)
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming'), BUNDLE_ID)
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'), BUNDLE_ID)
}

function normalizeHex(value) {
  return value.replace(/[^0-9a-fA-F]/g, '').toLowerCase()
}

function certFingerprint(certPem) {
  const cert = new X509Certificate(certPem)
  return normalizeHex(cert.fingerprint256)
}

function assertKeyMatchesCert(certPem, keyPem) {
  const cert = new X509Certificate(certPem)
  const key = createPrivateKey(keyPem)
  const derivedPublic = createPublicKey(key)
  const certPublic = cert.publicKey
  const derivedDer = derivedPublic.export({ type: 'spki', format: 'der' })
  const certDer = certPublic.export({ type: 'spki', format: 'der' })
  if (!derivedDer.equals(certDer)) {
    throw new Error('私钥与客户端证书不匹配，拒绝导入；请从团队密钥库重新获取同一 credential_id 的固定凭证包')
  }
}

function validatePublicConfig(parsed) {
  if (!parsed || typeof parsed !== 'object') {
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
  const expected = normalizeHex(typeof mtls.certSha256 === 'string' ? mtls.certSha256 : '')
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error('public-config.json mtls.certSha256 必须是 64 位十六进制 SHA-256')
  }
  const hosts = Array.isArray(mtls.allowedHosts)
    ? mtls.allowedHosts.map((host) => (typeof host === 'string' ? host.trim().toLowerCase() : ''))
    : []
  if (hosts.length === 0 || hosts.some((host) => !host || /[/@?#\s]/.test(host))) {
    throw new Error('public-config.json mtls.allowedHosts 必须是非空合法主机列表')
  }
  return { expected, credentialId, hosts }
}

async function loadPublicConfig(bundleDir) {
  const configPath = path.join(bundleDir, PUBLIC_CONFIG_NAME)
  if (!existsSync(configPath)) {
    throw new Error(`缺少公开配置: ${configPath}\n请从团队密钥库获取包含 public-config.json 的固定凭证包后重试。`)
  }
  const raw = await readFile(configPath, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`public-config.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  return { raw, ...validatePublicConfig(parsed) }
}

async function copyMode600(source, target) {
  await copyFile(source, target)
  await chmod(target, 0o600)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const sourceDir = args.source || process.env.TJG_DEV_SECRETS_DIR || path.join(homedir(), '.config', 'tjg', 'dev-secrets', 'dev-local')
  const srcCert = path.join(sourceDir, CERT_NAME)
  const srcKey = path.join(sourceDir, KEY_NAME)

  for (const [label, file] of [
    ['证书', srcCert],
    ['私钥', srcKey]
  ]) {
    if (!existsSync(file)) {
      throw new Error(`缺少开发固定${label}: ${file}\n请从团队密钥库获取 dev-local 固定凭证包后重试；本脚本不会自动生成证书/密钥。`)
    }
  }

  const certPem = await readFile(srcCert, 'utf8')
  const keyPem = await readFile(srcKey, 'utf8')
  assertKeyMatchesCert(certPem, keyPem)

  const fingerprint = certFingerprint(certPem)
  const publicConfig = await loadPublicConfig(sourceDir)
  if (publicConfig.expected !== fingerprint) {
    throw new Error(`开发凭证包指纹不一致：public-config.json 期望 ${publicConfig.expected}，实际 ${fingerprint}；请重新从密钥库获取固定凭证包`)
  }

  const targetDir = path.join(appDataDir(), 'client-mtls')
  const dstCert = path.join(targetDir, CERT_NAME)
  const dstKey = path.join(targetDir, KEY_NAME)
  const dstPublicConfig = path.join(targetDir, PUBLIC_CONFIG_NAME)
  await mkdir(targetDir, { recursive: true, mode: 0o700 })
  await chmod(targetDir, 0o700)

  const dstKeyExists = existsSync(dstKey)
  const sameExisting =
    dstKeyExists &&
    existsSync(dstCert) &&
    existsSync(dstPublicConfig) &&
    (await readFile(dstCert, 'utf8')) === certPem &&
    (await readFile(dstKey, 'utf8')) === keyPem &&
    (await readFile(dstPublicConfig, 'utf8')) === publicConfig.raw

  if (sameExisting) {
    console.log(`mTLS dev 凭证已就绪（幂等跳过）：SHA-256 ${fingerprint}`)
  } else {
    if (dstKeyExists && !args.force) {
      throw new Error(
        '目标目录已存在不同的 mTLS 凭据；如确认轮换为新的固定开发凭证包，请执行 pnpm dev:prepare -- --force'
      )
    }
    await copyMode600(srcCert, dstCert)
    await copyMode600(srcKey, dstKey)
    await copyMode600(path.join(sourceDir, PUBLIC_CONFIG_NAME), dstPublicConfig)
    console.log(`已导入固定 mTLS dev 凭证：${targetDir}（credentialId=${publicConfig.credentialId}，SHA-256 ${fingerprint}）`)
  }

  if (args.removeSource) {
    await unlink(srcCert)
    await unlink(srcKey)
    console.log('已删除来源临时证书/私钥文件（凭证已复制到应用私有目录）')
  }

  console.log('下一步：pnpm td（Tauri 运行时，联调本地 app_only + mTLS 后端）；不要用 pnpm dev 直连后端。')
}

main().catch((error) => {
  console.error(`[dev:prepare] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
