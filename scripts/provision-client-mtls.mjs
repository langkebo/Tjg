/**
 * provision-client-mtls — 把后端签发的客户端 mTLS 证书安装到 Tjg 本机数据目录。
 *
 * 对应后端 `synapse-rust/scripts/ops/client_mtls_cert.sh issue|revoke|crl` 的客户端侧：
 *   - 获取：把签发的 `client-tjg.pem` / `client-tjg.key` 原子写入本机数据目录；
 *   - 轮换：重新签发后再次运行本脚本覆盖，重启应用即生效；
 *   - 吊销恢复：后端吊销并刷新 CRL 后，重新签发并再次运行本脚本。
 *
 * 安装前会用 Node 内置 crypto 校验证书与私钥匹配、证书在有效期内，避免把不匹配或
 * 过期的证书写入目标目录导致应用彻底无法连接。私钥文件权限固定为 0600。
 *
 * 用法：
 *   node scripts/provision-client-mtls.mjs [--cert <pem>] [--key <key>] [--data-dir <dir>]
 *   node scripts/provision-client-mtls.mjs --status [--data-dir <dir>]
 *   node scripts/provision-client-mtls.mjs --dry-run [...]
 */

import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_IDENTIFIER = 'com.tjg.pc'
const CERT_FILE = 'client-tjg.pem'
const KEY_FILE = 'client-tjg.key'
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 计算各平台默认的 Tjg 应用数据目录（与 Tauri `app.path().app_data_dir()` 对齐）。
 */
export function resolveAppDataDir({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (platform === 'darwin') {
    return path.join(homedir, 'Library', 'Application Support', APP_IDENTIFIER)
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homedir, 'AppData', 'Roaming')
    return path.join(appData, APP_IDENTIFIER)
  }
  const dataHome = env.XDG_DATA_HOME || path.join(homedir, '.local', 'share')
  return path.join(dataHome, APP_IDENTIFIER)
}

export function resolveTargetDir({ dataDir, platform, env, homedir } = {}) {
  const base = dataDir ? path.resolve(dataDir) : resolveAppDataDir({ platform, env, homedir })
  return path.join(base, 'client-mtls')
}

/**
 * 校验证书与私钥：类型可解析、公钥匹配、当前时间在有效期内。
 */
export function validateClientIdentity(certPem, keyPem, now = new Date()) {
  let cert
  try {
    cert = new X509Certificate(certPem)
  } catch (err) {
    throw new Error(`invalid client certificate PEM: ${err.message}`)
  }
  let privateKey
  try {
    privateKey = createPrivateKey(keyPem)
  } catch (err) {
    throw new Error(`invalid client private key PEM: ${err.message}`)
  }
  const certSpki = cert.publicKey.export({ type: 'spki', format: 'der' })
  const keySpki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  if (!certSpki.equals(keySpki)) {
    throw new Error('client certificate public key does not match private key')
  }
  const validFrom = new Date(cert.validFrom)
  const validTo = new Date(cert.validTo)
  if (Number.isNaN(validFrom.getTime()) || Number.isNaN(validTo.getTime())) {
    throw new Error('client certificate has invalid validity window')
  }
  if (now < validFrom) {
    throw new Error(`client certificate is not valid yet (validFrom=${cert.validFrom})`)
  }
  if (now > validTo) {
    throw new Error(`client certificate has expired (validTo=${cert.validTo})`)
  }
  return {
    subject: cert.subject,
    issuer: cert.issuer,
    serialNumber: cert.serialNumber,
    validFrom: cert.validFrom,
    validTo: cert.validTo
  }
}

function atomicWrite(filePath, data, mode) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, data, { mode })
  fs.chmodSync(tmp, mode)
  fs.renameSync(tmp, filePath)
}

/**
 * 安装/轮换客户端证书到 `<targetDir>/client-tjg.pem|key`。
 * 先完成全部校验再写入，写入失败不会破坏已安装的有效证书。
 */
export function provisionClientMtls({ certPath, keyPath, targetDir, now = new Date(), dryRun = false }) {
  if (!certPath || !keyPath) {
    throw new Error('certPath and keyPath are required')
  }
  if (!fs.existsSync(certPath)) {
    throw new Error(`certificate file not found: ${certPath}`)
  }
  if (!fs.existsSync(keyPath)) {
    throw new Error(`private key file not found: ${keyPath}`)
  }
  const certPem = fs.readFileSync(certPath)
  const keyPem = fs.readFileSync(keyPath)
  const info = validateClientIdentity(certPem.toString('utf8'), keyPem.toString('utf8'), now)
  const targetCert = path.join(targetDir, CERT_FILE)
  const targetKey = path.join(targetDir, KEY_FILE)
  const previous = inspectInstalled(targetDir, now)
  if (!dryRun) {
    fs.mkdirSync(targetDir, { recursive: true })
    atomicWrite(targetKey, keyPem, 0o600)
    atomicWrite(targetCert, certPem, 0o644)
  }
  return {
    ...info,
    certPath: targetCert,
    keyPath: targetKey,
    dryRun,
    previous
  }
}

/**
 * 查看目标目录当前已安装证书（不存在时返回 installed: false）。
 */
export function inspectInstalled(targetDir, now = new Date()) {
  const certPath = path.join(targetDir, CERT_FILE)
  const keyPath = path.join(targetDir, KEY_FILE)
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    return { installed: false, certPath, keyPath }
  }
  try {
    const info = validateClientIdentity(
      fs.readFileSync(certPath, 'utf8'),
      fs.readFileSync(keyPath, 'utf8'),
      now
    )
    const keyMode = fs.statSync(keyPath).mode & 0o777
    return { installed: true, certPath, keyPath, keyMode, ...info }
  } catch (err) {
    return { installed: true, certPath, keyPath, broken: err.message }
  }
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--status') {
      args.status = true
    } else if (arg === '--dry-run') {
      args.dryRun = true
    } else if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--cert' || arg === '--key' || arg === '--data-dir') {
      const value = argv[i + 1]
      if (!value) throw new Error(`missing value for ${arg}`)
      args[arg.slice(2)] = value
      i += 1
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return args
}

function printUsage() {
  process.stdout.write(
    [
      'Usage:',
      '  node scripts/provision-client-mtls.mjs [--cert <pem>] [--key <key>] [--data-dir <dir>] [--dry-run]',
      '  node scripts/provision-client-mtls.mjs --status [--data-dir <dir>]',
      ''
    ].join('\n')
  )
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`provision-client-mtls: ${err.message}\n`)
    process.exit(1)
  }
  if (args.help) {
    printUsage()
    return
  }
  const targetDir = resolveTargetDir({ dataDir: args['data-dir'] })
  if (args.status) {
    const current = inspectInstalled(targetDir)
    process.stdout.write(`${JSON.stringify(current, null, 2)}\n`)
    if (current.broken) process.exitCode = 1
    return
  }
  const certPath = args.cert || path.join(repoRoot, 'certs', 'client-mtls', CERT_FILE)
  const keyPath = args.key || path.join(repoRoot, 'certs', 'client-mtls', KEY_FILE)
  try {
    const result = provisionClientMtls({ certPath, keyPath, targetDir, dryRun: Boolean(args.dryRun) })
    const action = args.dryRun ? 'validated (dry-run)' : 'installed'
    process.stdout.write(
      `client mTLS certificate ${action}: subject=${result.subject} serial=${result.serialNumber} ` +
        `validTo=${result.validTo}\n  cert=${result.certPath}\n  key=${result.keyPath}\n` +
        '重启 Tjg 应用后生效。\n'
    )
  } catch (err) {
    process.stderr.write(`provision-client-mtls: ${err.message}\n`)
    process.exit(1)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
