/**
 * 安装态 SDK 客户端接入契约校验。
 *
 * 目的：Tjg 的 `node_modules/matrix-js-sdk` 不仅版本号/文件指纹要对上 pin，还必须真的
 * 带有后端契约单源生成的客户端接入能力：
 *   - `M_CLIENT_*` 错误码与 HTTP 状态（对齐 `tests/fixtures/backend-matrix-errors.json`）；
 *   - Proof 请求头常量（X-Tjg-*）；
 *   - 匿名路由与媒体能力声明（对齐 Tjg 本地 `clientProofRoutes.json` / vectors fixture）；
 *   - 会话失效回调 `SessionInvalidated` 与 token 清理入口。
 *
 * 任何一项缺失或与 fixture 不一致都以退出码 1 失败（fail-closed）。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 契约中固定的 Proof 头集合（顺序无关）。 */
export const EXPECTED_PROOF_HEADERS = {
  PROOF_VERSION: 'X-Tjg-Proof-Version',
  INSTALL_ID: 'X-Tjg-Install-Id',
  KEY_ID: 'X-Tjg-Key-Id',
  TIMESTAMP: 'X-Tjg-Timestamp',
  NONCE: 'X-Tjg-Nonce',
  TOKEN_HASH: 'X-Tjg-Token-Hash',
  PUBLIC_KEY: 'X-Tjg-Public-Key',
  PROOF: 'X-Tjg-Proof',
  ATTESTATION: 'X-Tjg-Attestation',
  PLATFORM: 'X-Tjg-Platform',
  KEY_BACKING: 'X-Tjg-Key-Backing'
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function sameArray(left, right) {
  return (
    Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((v, i) => v === right[i])
  )
}

function sameObject(left, right) {
  if (!left || typeof left !== 'object' || !right || typeof right !== 'object') return false
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return sameArray(leftKeys, rightKeys) && leftKeys.every((key) => left[key] === right[key])
}

async function importInstalledModule(absPath) {
  if (!fs.existsSync(absPath)) return null
  try {
    return await import(pathToFileURL(absPath).href)
  } catch {
    return null
  }
}

/**
 * @param {{ installedSdkRoot?: string, tjgRoot?: string }} [options]
 * @returns {Promise<{ ok: boolean, problems: string[], summary: string }>}
 */
export async function verifyInstalledClientAccess(options = {}) {
  const installedSdkRoot = options.installedSdkRoot ?? path.join(repoRoot, 'node_modules', 'matrix-js-sdk')
  const tjgRoot = options.tjgRoot ?? repoRoot
  const problems = []

  const routesPath = path.join(tjgRoot, 'src/services/matrix/network/clientProofRoutes.json')
  const vectorsPath = path.join(
    tjgRoot,
    'src/services/matrix/network/__tests__/fixtures/tjg-client-proof-v1-vectors.json'
  )
  const backendErrorsPath = path.join(tjgRoot, 'tests/fixtures/backend-matrix-errors.json')
  for (const fixturePath of [routesPath, vectorsPath, backendErrorsPath]) {
    if (!fs.existsSync(fixturePath)) problems.push(`missing local contract fixture: ${fixturePath}`)
  }
  if (problems.length > 0) return { ok: false, problems, summary: '' }

  const routes = readJson(routesPath)
  const vectorsSha256 = crypto.createHash('sha256').update(fs.readFileSync(vectorsPath)).digest('hex')
  const backendErrors = readJson(backendErrorsPath).errors ?? []
  const expectedClientStatuses = Object.fromEntries(
    backendErrors
      .filter((entry) => String(entry?.errcode ?? '').startsWith('M_CLIENT_'))
      .map((entry) => [entry.errcode, entry.httpStatus])
  )
  const expectedClientErrors = Object.fromEntries(Object.keys(expectedClientStatuses).map((code) => [code, code]))

  const libRoot = path.join(installedSdkRoot, 'lib')
  const generated = await importInstalledModule(path.join(libRoot, '@types/client-access-contract.generated.js'))
  if (!generated) {
    return {
      ok: false,
      problems: [
        `cannot import installed generated contract module: ${path.join(libRoot, '@types/client-access-contract.generated.js')}`
      ],
      summary: ''
    }
  }

  if (!sameObject(generated.CLIENT_ACCESS_ERROR_CODES, expectedClientErrors)) {
    problems.push(
      `installed CLIENT_ACCESS_ERROR_CODES mismatch backend fixture: ${JSON.stringify(generated.CLIENT_ACCESS_ERROR_CODES)}`
    )
  }
  if (!sameObject(generated.CLIENT_ACCESS_ERROR_HTTP_STATUS, expectedClientStatuses)) {
    problems.push(
      `installed CLIENT_ACCESS_ERROR_HTTP_STATUS mismatch backend fixture: ${JSON.stringify(generated.CLIENT_ACCESS_ERROR_HTTP_STATUS)}`
    )
  }
  if (!sameObject(generated.CLIENT_PROOF_HEADERS, EXPECTED_PROOF_HEADERS)) {
    problems.push(`installed CLIENT_PROOF_HEADERS mismatch: ${JSON.stringify(generated.CLIENT_PROOF_HEADERS)}`)
  }
  if (!sameArray(generated.CLIENT_ACCESS_ANONYMOUS_PATHS, routes.anonymous_paths)) {
    problems.push('installed CLIENT_ACCESS_ANONYMOUS_PATHS mismatch Tjg clientProofRoutes.json')
  }
  if (generated.CLIENT_ACCESS_CONTRACT_METADATA?.fixtureSha256 !== vectorsSha256) {
    problems.push(
      `installed fixtureSha256 mismatch: ${generated.CLIENT_ACCESS_CONTRACT_METADATA?.fixtureSha256 ?? '(missing)'} != ${vectorsSha256}`
    )
  }
  if (generated.CLIENT_ACCESS_CONTRACT_METADATA?.version !== routes.contract_version) {
    problems.push(
      `installed contract version mismatch: ${generated.CLIENT_ACCESS_CONTRACT_METADATA?.version ?? '(missing)'} != ${routes.contract_version}`
    )
  }
  if (
    !sameObject(generated.CLIENT_ACCESS_MEDIA_CAPABILITIES, {
      authenticatedEndpoint: true,
      queryAccessTokenAllowed: false
    })
  ) {
    problems.push(
      `installed media capabilities must be authenticated endpoint without query token: ${JSON.stringify(generated.CLIENT_ACCESS_MEDIA_CAPABILITIES)}`
    )
  }

  // 编译后的 SDK 源码使用无扩展名相对导入（由打包器/TS 解析），Node 直接 import
  // 需要额外 loader；这里用源码文本校验已安装产物确实消费了生成常量与回调。
  const errorsPath = path.join(libRoot, '@types/errors.js')
  const errorsSource = fs.existsSync(errorsPath) ? fs.readFileSync(errorsPath, 'utf8') : ''
  if (!errorsSource) {
    problems.push(`missing installed errors module: ${errorsPath}`)
  } else {
    if (!errorsSource.includes('CLIENT_ACCESS_ERROR_CODES'))
      problems.push('installed errors.js does not consume CLIENT_ACCESS_ERROR_CODES')
    if (!errorsSource.includes('CLIENT_ACCESS_ERROR_HTTP_STATUS')) {
      problems.push('installed errors.js does not consume CLIENT_ACCESS_ERROR_HTTP_STATUS')
    }
    for (const fn of [
      'isClientAccessErrorCode',
      'isClientProofRetryableErrorCode',
      'isClientReauthRequiredErrorCode'
    ]) {
      if (!new RegExp(`export function ${fn}\\b`).test(errorsSource)) {
        problems.push(`installed errors.js missing ${fn}`)
      }
    }
  }

  const httpInterface = await importInstalledModule(path.join(libRoot, 'http-api/interface.js'))
  if (!httpInterface?.HttpApiEvent || !('SessionInvalidated' in httpInterface.HttpApiEvent)) {
    problems.push('installed HttpApiEvent missing SessionInvalidated')
  }
  const fetchPath = path.join(libRoot, 'http-api/fetch.js')
  const fetchSource = fs.existsSync(fetchPath) ? fs.readFileSync(fetchPath, 'utf8') : ''
  if (!/emitSessionInvalidated\s*\(/.test(fetchSource) || !fetchSource.includes('SessionInvalidated')) {
    problems.push('installed FetchHttpApi missing emitSessionInvalidated callback')
  }
  const refreshPath = path.join(libRoot, 'http-api/refresh.js')
  const refreshSource = fs.existsSync(refreshPath) ? fs.readFileSync(refreshPath, 'utf8') : ''
  if (!/clearTokens\s*\(/.test(refreshSource)) {
    problems.push('installed TokenRefresher missing clearTokens')
  }
  const packageJsonPath = path.join(installedSdkRoot, 'package.json')
  const installedVersion = fs.existsSync(packageJsonPath) ? readJson(packageJsonPath).version : ''
  if (!installedVersion) problems.push(`cannot read installed SDK version from ${packageJsonPath}`)

  return {
    ok: problems.length === 0,
    problems,
    summary: `client-access installed contract v${installedVersion}: ${Object.keys(expectedClientErrors).length} error codes, ${routes.anonymous_paths?.length ?? 0} anonymous paths, SessionInvalidated callback`
  }
}

function isDirectRun() {
  const entry = process.argv[1]
  if (!entry) return true
  try {
    return fs.realpathSync.native(entry) === fs.realpathSync.native(fileURLToPath(import.meta.url))
  } catch {
    return true
  }
}

if (isDirectRun()) {
  const result = await verifyInstalledClientAccess()
  if (!result.ok) {
    process.stderr.write('verify-installed-client-access: FAIL\n')
    for (const problem of result.problems) process.stderr.write(`  - ${problem}\n`)
    process.exit(1)
  }
  process.stdout.write(`verify-installed-client-access: OK — ${result.summary}\n`)
}
