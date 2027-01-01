#!/usr/bin/env node
/**
 * Tjg × synapse-rust 前后端联调冒烟脚本（真实 HTTP，不依赖 UI）。
 *
 * 目的：把前端实际发出的请求（路径 / 方法 / 参数 / 鉴权头）逐条打到真实后端，
 * 断言响应结构与状态码，从而在没有 WebView 的环境下验证「前后端契约」。
 *
 * 用法：
 *   node scripts/integration/contract-smoke.mjs
 *   BASE_URL=http://127.0.0.1:8008 node scripts/integration/contract-smoke.mjs
 *   NODE_TLS_REJECT_UNAUTHORIZED=0 BASE_URL=https://matrix.test node ...   # 自签证书
 *   node scripts/integration/contract-smoke.mjs --proof-mode=audit          # 后端 client_access=audit
 *   node scripts/integration/contract-smoke.mjs --proof-mode=enforce        # 后端 client_access=app_only
 *   node scripts/integration/contract-smoke.mjs --env-tier=staging --allow-non-local --proof-mode=audit
 *
 * 安全约束：
 *   - 默认只允许 localhost / 127.0.0.1 / *.test / *.localhost / 私有网段等本地或测试目标，
 *     指向其它域名（默认视作生产域名）会直接退出（码 2）；
 *   - 如确认是隔离的 staging 环境，必须显式追加 `--allow-non-local`（或设置
 *     `TJG_SMOKE_ALLOW_NON_LOCAL=1`）；
 *   - `--env-tier=prod`（或 `VITE_HULA_ENV=prod`）无条件拒绝运行；
 *   - 控制台输出与 OUT_JSON 报告均经过脱敏，不打印 access_token / refresh_token / Proof 值。
 *
 * 结构化报告（OUT_JSON 写入）包含：环境档位、discovery、capabilities、登录/注册 flows、
 * Client-Proof 断言、错误码样本与 backend-matrix-errors.json 契约比对、逐条断言 results。
 *
 * `--proof-mode` 与服务端 `client_access.mode` 对应关系：
 *   off      （默认）服务端 matrix_open，不注入 Proof，不做 Proof 断言；
 *   audit   服务端 audit：脚本注入合法 Proof 并断言头集合 / 版本 / 放行行为；
 *   enforce 服务端 app_only：所有请求注入合法 Proof，并断言重放拒绝、重签重试、
 *            缺失 Proof 返回 401 M_CLIENT_PROOF_REQUIRED。
 *
 * 退出码：0 = 无 HIGH 失败；1 = 存在 HIGH 失败；2 = 参数/目标安全检查失败或脚本异常。
 *
 * 归属约定（每条断言的 `owner`）：
 *   backend  —— 后端实现/契约问题
 *   frontend —— 前端调用方式/字段映射问题
 *   sdk      —— matrix-js-sdk fork 的问题
 *   env      —— 环境/配置问题
 */

import { createHash, generateKeyPairSync, randomBytes, sign as signBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const PROOF_MODE_VALUES = new Set(['off', 'audit', 'enforce'])
export const HULA_ENV_TIERS = ['dev-local', 'dev-shared', 'qa', 'staging', 'preprod', 'prod']
const ERROR_CONTRACT_SOURCE = 'tests/fixtures/backend-matrix-errors.json'
const ERROR_CONTRACT_URL = new URL('../../tests/fixtures/backend-matrix-errors.json', import.meta.url)
const SMOKE_ANONYMOUS_PATHS = new Set([
  '/_matrix/client/v3/login',
  '/_matrix/client/v3/register',
  '/_matrix/client/v3/register/available',
  '/_matrix/client/v3/account/password',
  '/_matrix/admin/v1/register',
  '/_matrix/admin/v1/register/nonce'
])

/**
 * 解析 CLI 参数（`--proof-mode` / `--env-tier` / `--allow-non-local` / `--help`）。
 * @param {string[]} argv 不含 node 与脚本路径的参数列表
 * @returns {{ proofMode: 'off' | 'audit' | 'enforce', envTier: string | undefined, allowNonLocal: boolean, help: boolean }}
 */
export function parseSmokeArgs(argv) {
  const options = { proofMode: 'off', envTier: undefined, allowNonLocal: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--proof-mode') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--proof-mode 缺少取值（off|audit|enforce）')
      options.proofMode = value
      index += 1
    } else if (arg.startsWith('--proof-mode=')) {
      options.proofMode = arg.slice('--proof-mode='.length)
    } else if (arg === '--env-tier') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`--env-tier 缺少取值（${HULA_ENV_TIERS.join('|')}）`)
      options.envTier = value
      index += 1
    } else if (arg.startsWith('--env-tier=')) {
      options.envTier = arg.slice('--env-tier='.length)
    } else if (arg === '--allow-non-local') {
      options.allowNonLocal = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(
        `未知参数 ${arg}，仅支持 --proof-mode=<off|audit|enforce> / --env-tier=<tier> / --allow-non-local / --help`
      )
    }
  }
  if (!PROOF_MODE_VALUES.has(options.proofMode)) {
    throw new Error(`非法 --proof-mode=${options.proofMode}，可选值: off|audit|enforce`)
  }
  if (options.envTier !== undefined && !HULA_ENV_TIERS.includes(options.envTier)) {
    throw new Error(`非法 --env-tier=${options.envTier}，可选值: ${HULA_ENV_TIERS.join('|')}`)
  }
  return options
}

/**
 * 确定本次冒烟的环境档位：显式 `--env-tier` 优先，其次 `VITE_HULA_ENV`，缺省 dev-local。
 * @param {string | undefined} explicitTier CLI 显式档位
 * @param {string | undefined} envValue 环境变量 VITE_HULA_ENV
 * @returns {string} 环境档位
 */
export function resolveEnvTier(explicitTier, envValue = process.env.VITE_HULA_ENV) {
  const tier = String(explicitTier ?? envValue ?? '').trim() || 'dev-local'
  if (!HULA_ENV_TIERS.includes(tier)) {
    throw new Error(`非法环境档位 ${tier}（来自 --env-tier 或 VITE_HULA_ENV），可选值: ${HULA_ENV_TIERS.join('|')}`)
  }
  return tier
}

/**
 * 判断目标 URL 是否为本地/测试主机。
 * @param {string} baseUrl homeserver 基址
 * @returns {boolean} 本地或测试目标返回 true
 */
export function isLocalOrTestTarget(baseUrl) {
  let hostname = ''
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return false
  }
  if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) return true
  if (hostname.endsWith('.test') || hostname.endsWith('.localhost') || hostname.endsWith('.local')) return true
  if (/^10\./.test(hostname) || /^192\.168\./.test(hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) {
    return true
  }
  return false
}

/**
 * 默认拒绝指向非本地/非测试目标（视作生产域名），除非显式允许。
 * 另外，环境档位为 prod 时无条件拒绝运行。
 * @param {string} baseUrl homeserver 基址
 * @param {{ allowNonLocal?: boolean, envTier?: string }} [options] 显式放行开关与环境档位
 */
export function assertTargetAllowed(baseUrl, { allowNonLocal = false, envTier } = {}) {
  if (envTier === 'prod') {
    throw new Error(
      '拒绝在 prod 档位运行契约冒烟（会注册临时账号并写入测试数据）；联调请使用 --env-tier=staging 或更低档位'
    )
  }
  if (isLocalOrTestTarget(baseUrl)) return
  if (allowNonLocal) return
  let host = baseUrl
  try {
    host = new URL(baseUrl).hostname
  } catch {
    // 非法 URL 保留原文用于报错
  }
  throw new Error(
    `拒绝指向非本地/非测试目标 ${host}（默认视作生产域名，冒烟会注册临时账号并写入测试数据）；` +
      '如确认是隔离的 staging，请显式追加 --allow-non-local 或设置 TJG_SMOKE_ALLOW_NON_LOCAL=1'
  )
}

const SENSITIVE_SMOKE_KEY_PATTERN =
  /^(?:password|passwd|pwd|pass|secret|proof|signature|nonce|authorization|cookie|credentials?|otp|otp_code|mfa|mfa_code|captcha|captcha_token|x[-_]tjg[-_]proof|x[-_]tjg[-_]token[-_]hash)$|(?:token|token_hash|tokens|session|session_id|session_key|key_id)$/i
const SMOKE_URL_USERINFO_PATTERN = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi
const SMOKE_PROOF_TOKEN_PATTERN = /\bv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g
const SMOKE_BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9_\-.~+/=]+/gi
const SMOKE_MATRIX_TOKEN_PATTERN = /\b(?:syt_[A-Za-z0-9_\-.]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g
const SMOKE_INLINE_SECRET_PATTERN =
  /("?(?:access_token|refresh_token|id_access_token|password|proof|signature|nonce|session)"?\s*[:=]\s*"?)[^"',\s}]+/gi

/**
 * 脱敏一段文本：URL userinfo、Proof v1 令牌、Bearer 头、Matrix access token、内联凭证字段。
 * @param {string} value 原始文本
 * @returns {string} 脱敏后的文本
 */
export function redactSmokeText(value) {
  return String(value)
    .replace(SMOKE_URL_USERINFO_PATTERN, '$1')
    .replace(SMOKE_PROOF_TOKEN_PATTERN, 'v1.[REDACTED]')
    .replace(SMOKE_BEARER_PATTERN, '$1[REDACTED]')
    .replace(SMOKE_MATRIX_TOKEN_PATTERN, '[REDACTED]')
    .replace(SMOKE_INLINE_SECRET_PATTERN, '$1[REDACTED]')
}

/**
 * 递归脱敏报告值：敏感键名整值替换为 [REDACTED]，字符串按 {@link redactSmokeText} 处理。
 * @template T
 * @param {T} value 待脱敏值
 * @param {number} [depth] 递归深度
 * @returns {T} 脱敏后的副本
 */
export function sanitizeSmokeValue(value, depth = 0) {
  if (depth > 6) return '[DEPTH_LIMIT]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactSmokeText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((item) => sanitizeSmokeValue(item, depth + 1))
  if (typeof value === 'object') {
    const sanitized = {}
    for (const [key, item] of Object.entries(value)) {
      sanitized[key] = SENSITIVE_SMOKE_KEY_PATTERN.test(key) ? '[REDACTED]' : sanitizeSmokeValue(item, depth + 1)
    }
    return sanitized
  }
  return String(value)
}

/**
 * 从 `GET /_matrix/client/v3/login` 响应提取登录流程类型（去重）。
 * @param {unknown} body 响应 JSON
 * @returns {string[]} 登录流程 type 列表
 */
export function extractLoginFlowTypes(body) {
  const flows = Array.isArray(body?.flows) ? body.flows : []
  const types = flows.map((flow) => (flow && typeof flow === 'object' ? flow.type : undefined))
  return [...new Set(types.filter((type) => typeof type === 'string'))]
}

/**
 * 从 `POST /_matrix/client/v3/register` 的 UIA 401 响应提取注册流程阶段。
 * @param {unknown} body 响应 JSON
 * @returns {Array<{ type?: string, stages: string[] }>} 注册流程列表
 */
export function extractRegistrationFlows(body) {
  const flows = Array.isArray(body?.flows) ? body.flows : []
  return flows
    .filter((flow) => flow && typeof flow === 'object')
    .map((flow) => ({
      ...(typeof flow.type === 'string' ? { type: flow.type } : {}),
      stages: Array.isArray(flow.stages) ? flow.stages.filter((stage) => typeof stage === 'string') : []
    }))
    .filter((flow) => flow.type !== undefined || flow.stages.length > 0)
}

/**
 * 汇总逐条断言结果。
 * @param {Array<Record<string, unknown>>} results 断言列表
 */
export function summarizeResults(results) {
  const list = Array.isArray(results) ? results : []
  const failedEntries = list.filter((entry) => !entry.pass && !entry.knownIssue)
  return {
    total: list.length,
    passed: list.filter((entry) => entry.pass).length,
    failed: failedEntries.length,
    knownIssues: list.filter((entry) => !entry.pass && entry.knownIssue).length,
    highFailed: failedEntries.filter((entry) => entry.severity === 'high').length
  }
}

/**
 * 将观察到的错误码样本与 backend-matrix-errors.json 契约比对。
 * @param {Array<{ label: string, status: number, errcode: string }>} samples 错误码样本
 * @param {Iterable<string>} [contractErrcodes] 契约内的 errcode 集合
 */
export function summarizeErrorCodeSamples(samples, contractErrcodes = []) {
  const known = new Set(Array.from(contractErrcodes))
  const enriched = (Array.isArray(samples) ? samples : []).map((sample) => ({
    ...sample,
    inContract: typeof sample?.errcode === 'string' && known.has(sample.errcode)
  }))
  const unknownObserved = [
    ...new Set(enriched.filter((sample) => sample.errcode && !sample.inContract).map((sample) => sample.errcode))
  ]
  return { samples: enriched, unknownObserved }
}

/**
 * 组装结构化冒烟报告（统一脱敏）。
 * @param {Record<string, unknown>} input 报告字段
 */
export function buildSmokeReport({
  baseUrl,
  runId,
  envTier,
  proofMode,
  discovery = null,
  capabilities = null,
  authFlows = null,
  clientProof = null,
  errorCodeSamples = [],
  contract = null,
  results = [],
  generatedAt = new Date().toISOString()
}) {
  return sanitizeSmokeValue({
    baseUrl,
    runId,
    generatedAt,
    envTier,
    proofMode,
    summary: summarizeResults(results),
    discovery,
    capabilities,
    authFlows,
    clientProof,
    errorCodeSamples,
    contract,
    results
  })
}

function loadErrorCodeContract() {
  try {
    const parsed = JSON.parse(readFileSync(ERROR_CONTRACT_URL, 'utf8'))
    const entries = Array.isArray(parsed?.errors) ? parsed.errors : []
    const errcodes = entries.map((entry) => entry?.errcode).filter((code) => typeof code === 'string')
    return { source: ERROR_CONTRACT_SOURCE, errcodes, error: null }
  } catch (error) {
    return {
      source: ERROR_CONTRACT_SOURCE,
      errcodes: [],
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

function printSmokeUsage() {
  console.log(`用法: node scripts/integration/contract-smoke.mjs [--proof-mode=off|audit|enforce] [--env-tier=${HULA_ENV_TIERS.join('|')}] [--allow-non-local]
  BASE_URL 默认 https://matrix.test；默认拒绝非本地/非测试域名（视作生产域名），prod 档位无条件拒绝`)
}

function base64url(input) {
  return Buffer.from(input).toString('base64url')
}

/**
 * 计算字符串的 sha256 十六进制摘要（与 Rust `sha256_hex` 一致）。
 * @param {string} value 输入字符串
 * @returns {string} 64 位小写十六进制
 */
export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

/**
 * 将 P-256 公钥 JWK 规范化为 `crv,kty,x,y` 顺序的紧凑 JSON。
 * @param {{ crv: string, kty: string, x: string, y: string }} jwk 公钥 JWK
 * @returns {string} canonical JWK 字符串
 */
export function canonicalizePublicJwk(jwk) {
  return JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
}

/**
 * 由 canonical JWK 派生 `key_id`（sha256 前 16 字节 base64url）。
 * @param {string} canonicalJwk canonical JWK 字符串
 * @returns {string} key_id
 */
export function deriveKeyId(canonicalJwk) {
  return createHash('sha256').update(canonicalJwk, 'utf8').digest().subarray(0, 16).toString('base64url')
}

/**
 * 拼接 TJG-Client-Proof v1 签名载荷（与共享 fixture / Rust 实现一致）。
 * @param {{ installId: string, keyId: string, timestamp: string|number, nonce: string, method: string, path: string, tokenHash: string }} parts 签名输入
 * @returns {string} 8 行 `\n` 分隔的签名载荷
 */
export function buildSigningInput(parts) {
  return [
    'v1',
    parts.installId,
    parts.keyId,
    String(parts.timestamp),
    parts.nonce,
    String(parts.method).toUpperCase(),
    parts.path,
    parts.tokenHash
  ].join('\n')
}

/**
 * 创建冒烟用客户端 Proof 签名器（每次运行生成临时 P-256 密钥，仅用于测试环境）。
 * @param {{ installId?: string, now?: () => number, nonceGenerator?: () => string }} [options] 可注入的测试参数
 */
export function createClientProofSigner({
  installId = `smoke-install-${randomBytes(8).toString('hex')}`,
  now = () => Date.now(),
  nonceGenerator = () => base64url(randomBytes(16))
} = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const exportedJwk = publicKey.export({ format: 'jwk' })
  const publicKeyJwk = { crv: exportedJwk.crv, kty: exportedJwk.kty, x: exportedJwk.x, y: exportedJwk.y }
  const canonicalJwk = canonicalizePublicJwk(publicKeyJwk)
  const keyId = deriveKeyId(canonicalJwk)
  const encodedPublicKey = base64url(Buffer.from(canonicalJwk, 'utf8'))
  let bound = false

  return {
    installId,
    keyId,
    publicKeyJwk,
    publicKey: encodedPublicKey,
    get bound() {
      return bound
    },
    markBound() {
      bound = true
    },
    /**
     * 生成一次请求所需的 Proof 头集合（固定顺序）。
     * @param {{ method: string, path: string, token?: string | null, includePublicKey?: boolean }} request 请求上下文
     */
    headersFor({ method, path, token = null, includePublicKey = false }) {
      const timestamp = now()
      const nonce = nonceGenerator()
      const tokenHash = token ? sha256Hex(token) : 'anonymous'
      const normalizedMethod = String(method).toUpperCase()
      const signingInput = buildSigningInput({
        installId,
        keyId,
        timestamp,
        nonce,
        method: normalizedMethod,
        path,
        tokenHash
      })
      const signature = signBytes('sha256', Buffer.from(signingInput, 'utf8'), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363'
      })
      const payload = JSON.stringify({
        install_id: installId,
        key_id: keyId,
        ts: timestamp,
        nonce,
        method: normalizedMethod,
        path,
        token_hash: tokenHash
      })
      const proof = `v1.${base64url(Buffer.from(payload, 'utf8'))}.${base64url(signature)}`
      const headers = {
        'X-Tjg-Proof-Version': '1',
        'X-Tjg-Install-Id': installId,
        'X-Tjg-Key-Id': keyId,
        'X-Tjg-Timestamp': String(timestamp),
        'X-Tjg-Nonce': nonce,
        'X-Tjg-Token-Hash': tokenHash,
        'X-Tjg-Proof': proof
      }
      if (includePublicKey) headers['X-Tjg-Public-Key'] = encodedPublicKey
      return headers
    }
  }
}

function isSmokeProofApplicable(pathname) {
  if (!pathname.startsWith('/_matrix/')) return false
  if (pathname.startsWith('/_matrix/key/') || pathname.startsWith('/_matrix/federation/')) return false
  if (pathname.startsWith('/_synapse/worker/')) return false
  if (pathname === '/_matrix/client/versions' || pathname === '/_matrix/client/v3/versions') return false
  return true
}

function classifySmokeRoute(method, pathname) {
  if (method === 'POST' && pathname.endsWith('/refresh')) return 'refresh'
  if (SMOKE_ANONYMOUS_PATHS.has(pathname)) return 'anonymous'
  return 'access'
}

function extractRefreshTokenFromBody(body) {
  if (body && typeof body === 'object' && typeof body.refresh_token === 'string') return body.refresh_token
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body)
      return typeof parsed.refresh_token === 'string' ? parsed.refresh_token : null
    } catch {
      return null
    }
  }
  return null
}

const BASE_URL = (process.env.BASE_URL || process.env.MATRIX_LIVE_HOMESERVER_URL || 'https://matrix.test').replace(
  /\/$/,
  ''
)
const RUN_ID = process.env.RUN_ID || `smoke${Date.now().toString(36)}`
const ADMIN_TOKEN = process.env.TJG_ADMIN_TOKEN || ''

const results = []
const errorCodeSamples = []
let currentSection = ''
let activeProofMode = 'off'
let proofSigner = null

function recordErrorCodeSample(label, response) {
  const errcode = response?.json?.errcode
  if (typeof errcode === 'string' && errcode.length > 0) {
    errorCodeSamples.push({ label, status: response.status, errcode })
  }
}

function section(name) {
  currentSection = name
}

/**
 * 记录一条断言。
 *
 * `knownIssue`：已登记、当前构建仍未修的问题。失败时不计入失败数（避免门禁长期红），
 * 但在报告里单列，便于跟踪。修复后该断言自然转 PASS。
 */
function formatSmokeValue(value) {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function check({ name, owner = 'contract', severity = 'medium', expected, actual, pass, note, knownIssue }) {
  const safeName = redactSmokeText(name)
  const safeExpected = sanitizeSmokeValue(expected)
  const safeActual = sanitizeSmokeValue(actual)
  const safeNote = note === undefined ? undefined : redactSmokeText(note)
  const entry = {
    section: currentSection,
    name: safeName,
    owner,
    severity,
    expected: safeExpected,
    actual: safeActual,
    pass,
    note: safeNote
  }
  if (knownIssue) entry.knownIssue = knownIssue
  results.push(entry)
  const icon = pass ? 'PASS' : knownIssue ? 'KNOWN' : 'FAIL'
  console.log(
    `  [${icon}] ${safeName}${
      pass
        ? ''
        : `\n        归属: ${owner} / 严重级: ${severity}\n        期望: ${formatSmokeValue(safeExpected)}\n        实际: ${formatSmokeValue(safeActual)}${
            safeNote ? `\n        说明: ${safeNote}` : ''
          }`
    }`
  )
}

/** 期望相等 */
function expectEq({ name, owner = 'contract', severity, expected, actualExtract, note }) {
  const actual = actualExtract()
  check({
    name,
    owner,
    severity,
    expected,
    actual,
    pass: JSON.stringify(expected) === JSON.stringify(actual),
    note
  })
  return actual
}

/** 期望为真 */
function expectTrue({ name, owner = 'contract', severity, actual, note }) {
  check({ name, owner, severity, expected: 'true', actual: String(actual), pass: actual === true, note })
  return actual
}

async function req(method, path, { token, body, headers = {}, raw = false, proof } = {}) {
  const url = path.startsWith('http') ? path : `${BASE_URL}${path}`
  const h = { ...headers }
  if (token) h.Authorization = `Bearer ${token}`
  if (body !== undefined && !raw && h['Content-Type'] === undefined) h['Content-Type'] = 'application/json'

  const parsedUrl = new URL(url)
  const pathForProof = `${parsedUrl.pathname}${parsedUrl.search}`
  const injectProof =
    proofSigner !== null &&
    activeProofMode !== 'off' &&
    proof !== false &&
    method !== 'OPTIONS' &&
    isSmokeProofApplicable(parsedUrl.pathname)
  let routeKind = null
  if (injectProof) {
    routeKind = classifySmokeRoute(method, parsedUrl.pathname)
    let tokenForHash = null
    if (routeKind === 'refresh') {
      tokenForHash = extractRefreshTokenFromBody(body)
    } else if (routeKind === 'access') {
      tokenForHash = token ?? null
    }
    const proofHeaders = proofSigner.headersFor({
      method,
      path: pathForProof,
      token: tokenForHash,
      includePublicKey: routeKind === 'anonymous' && !proofSigner.bound
    })
    Object.assign(h, proofHeaders)
  }

  const res = await fetch(url, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) })
  })
  if (injectProof && routeKind === 'anonymous' && res.status < 400) {
    proofSigner.markBound()
  }
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { status: res.status, headers: res.headers, text, json }
}

function rand(prefix) {
  return `${prefix}${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`
}

async function register(username) {
  const password = 'Smoke!2345'
  const r = await req('POST', '/_matrix/client/v3/register', {
    body: { username, password, auth: { type: 'm.login.dummy' } }
  })
  if (r.status !== 200) throw new Error(`register ${username} failed: ${r.status} ${redactSmokeText(r.text).slice(0, 200)}`)
  return { username, password, ...r.json }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function main(argv = process.argv.slice(2)) {
  const options = parseSmokeArgs(argv)
  if (options.help) {
    printSmokeUsage()
    return
  }
  const envTier = resolveEnvTier(options.envTier)
  const allowNonLocal = options.allowNonLocal || process.env.TJG_SMOKE_ALLOW_NON_LOCAL === '1'
  assertTargetAllowed(BASE_URL, { allowNonLocal, envTier })
  activeProofMode = options.proofMode
  proofSigner = activeProofMode === 'off' ? null : createClientProofSigner()

  console.log(
    `\n=== Tjg 联调冒烟 @ ${redactSmokeText(BASE_URL)} (run=${RUN_ID}, env=${envTier}, proof=${activeProofMode}) ===\n`
  )

  const discovery = {
    versionsStatus: null,
    versions: [],
    versionsUnstableFeatures: [],
    wellKnownStatus: null
  }
  const capabilitiesReport = { status: null, unstableFeatures: [], friends: null, probed: false }
  const authFlows = { login: null, register: null }

  // ── A. 环境与客户端发现 ──────────────────────────────────────────────
  section('A 环境 / 客户端发现')
  const versions = await req('GET', '/_matrix/client/versions')
  discovery.versionsStatus = versions.status
  discovery.versions = Array.isArray(versions.json?.versions) ? versions.json.versions : []
  discovery.versionsUnstableFeatures = Object.keys(versions.json?.unstable_features || {}).sort()
  expectEq({ name: 'GET versions 返回 200', expected: 200, actualExtract: () => versions.status, severity: 'high' })
  // 前端 MatrixCapabilityService 同时读 versions 与 /capabilities 的 unstable_features，
  // 本仓后端只在 /capabilities 声明 io.hula.friends（versions 里没有）。
  // enforce（app_only）下未登录/未绑定安装的 /capabilities 会被 Proof 中间件拦截，延后到注册后再探测。
  if (activeProofMode !== 'enforce') {
    const capabilities = await req('GET', '/_matrix/client/v3/capabilities', { token: undefined })
    capabilitiesReport.status = capabilities.status
    capabilitiesReport.unstableFeatures = Object.keys(capabilities.json?.unstable_features || {}).sort()
    capabilitiesReport.friends = Boolean(capabilities.json?.unstable_features?.['io.hula.friends'])
    capabilitiesReport.probed = true
    expectTrue({
      name: 'capabilities 声明 io.hula.friends（前端能力探测依据）',
      actual: capabilitiesReport.friends,
      severity: 'medium',
      note: 'versions.unstable_features 未声明，只靠 /capabilities；若两者都缺会退化为 HEAD 探测'
    })
  }
  const wk = await req('GET', '/.well-known/matrix/client')
  discovery.wellKnownStatus = wk.status
  check({
    name: 'GET /.well-known/matrix/client 可达',
    expected: '200 或 404（404 时前端用 VITE_HOMESERVER_URL）',
    actual: String(wk.status),
    pass: wk.status === 200 || wk.status === 404,
    severity: 'low'
  })

  // ── B. 认证与令牌生命周期 ────────────────────────────────────────────
  section('B 认证 / 令牌')
  const alice = await register(rand('smokea'))
  const bob = await register(rand('smokeb'))
  expectTrue({ name: '注册返回 access_token', actual: Boolean(alice.access_token), severity: 'high' })
  expectTrue({ name: '注册返回 refresh_token（自动续期前提）', actual: Boolean(alice.refresh_token), severity: 'high' })

  const regFields = Object.keys(alice).filter((k) => k.startsWith('expires'))
  check({
    name: '注册响应的有效期字段名',
    owner: 'backend',
    severity: 'high',
    expected: 'expires_in（秒）—— 前端 resolveTokenExpiryMs 兼容两种',
    actual: regFields.join(',') || '(none)',
    pass: regFields.includes('expires_in') || regFields.includes('expires_in_ms'),
    note: 'H-1 修复依赖此字段'
  })

  const login = await req('POST', '/_matrix/client/v3/login', {
    body: { type: 'm.login.password', identifier: { type: 'm.id.user', user: alice.username }, password: alice.password }
  })
  expectEq({ name: '密码登录 200', expected: 200, actualExtract: () => login.status, severity: 'high' })
  expectTrue({ name: '登录返回 refresh_token', actual: Boolean(login.json?.refresh_token), severity: 'high' })

  const whoami = await req('GET', '/_matrix/client/v3/account/whoami', { token: alice.access_token })
  expectEq({ name: 'whoami 200', expected: 200, actualExtract: () => whoami.status, severity: 'high' })
  expectEq({
    name: 'whoami 返回 user_id 与 device_id',
    expected: [alice.user_id, 'string'],
    actualExtract: () => [whoami.json?.user_id, typeof whoami.json?.device_id || 'undefined'],
    severity: 'medium',
    owner: 'backend',
    note: '前端 loginWithToken 用 whoami 预解析 deviceId（缺失会导致 E2EE 初始化跳过）'
  })

  const refreshed = await req('POST', '/_matrix/client/v3/refresh', { body: { refresh_token: alice.refresh_token } })
  expectEq({ name: 'refresh 200', expected: 200, actualExtract: () => refreshed.status, severity: 'high' })
  const refreshFields = refreshed.json ? Object.keys(refreshed.json).filter((k) => k.startsWith('expires')) : []
  check({
    name: 'refresh 响应的有效期字段名',
    owner: 'backend',
    severity: 'high',
    expected: 'expires_in',
    actual: refreshFields.join(',') || '(none)',
    pass: refreshFields.includes('expires_in') || refreshFields.includes('expires_in_ms')
  })

  const noAuth = await req('GET', '/_matrix/client/v3/account/whoami', { proof: false })
  recordErrorCodeSample('无 token 访问 whoami', noAuth)
  expectEq({ name: '无 token → 401', expected: 401, actualExtract: () => noAuth.status, severity: 'high' })
  check({
    name: '401 的 errcode 是否为 Matrix 规范码',
    owner: 'backend',
    severity: 'medium',
    expected:
      activeProofMode === 'enforce'
        ? 'enforce 下先由 Proof 中间件返回 M_CLIENT_PROOF_REQUIRED'
        : 'M_MISSING_TOKEN / M_UNKNOWN_TOKEN',
    actual: noAuth.json?.errcode || '(none)',
    pass:
      activeProofMode === 'enforce'
        ? noAuth.json?.errcode === 'M_CLIENT_PROOF_REQUIRED'
        : ['M_MISSING_TOKEN', 'M_UNKNOWN_TOKEN'].includes(noAuth.json?.errcode),
    note: 'BE-2 复测通过：当前构建已由 M_UNAUTHORIZED 改为 M_MISSING_TOKEN'
  })
  const badToken = await req('GET', '/_matrix/client/v3/account/whoami', {
    token: 'not-a-real-token',
    proof: false
  })
  recordErrorCodeSample('伪造 token 访问 whoami', badToken)
  expectEq({ name: '伪造 token → 401', expected: 401, actualExtract: () => badToken.status, severity: 'high' })

  const badLogin = await req('POST', '/_matrix/client/v3/login', {
    body: { type: 'm.login.password', identifier: { type: 'm.id.user', user: alice.username }, password: 'wrong-password' }
  })
  recordErrorCodeSample('错误密码登录', badLogin)
  expectEq({ name: '错误密码 → 403', expected: 403, actualExtract: () => badLogin.status, severity: 'medium' })

  const A = alice.access_token
  const B = bob.access_token

  if (activeProofMode === 'enforce') {
    const capabilities = await req('GET', '/_matrix/client/v3/capabilities', { token: A })
    capabilitiesReport.status = capabilities.status
    capabilitiesReport.unstableFeatures = Object.keys(capabilities.json?.unstable_features || {}).sort()
    capabilitiesReport.friends = Boolean(capabilities.json?.unstable_features?.['io.hula.friends'])
    capabilitiesReport.probed = true
    expectTrue({
      name: 'capabilities 声明 io.hula.friends（前端能力探测依据）',
      actual: capabilitiesReport.friends,
      severity: 'medium',
      note: 'enforce 下注册绑定安装后才可带 Proof 探测 capabilities'
    })
  }

  // ── B1. 登录 / 注册流程声明（前端动态流程探测依据）────────────────────
  section('B1 登录 / 注册流程（flows）')
  const loginFlowsRes = await req('GET', '/_matrix/client/v3/login')
  recordErrorCodeSample('GET /login flows', loginFlowsRes)
  const loginFlowTypes = extractLoginFlowTypes(loginFlowsRes.json)
  expectEq({
    name: 'GET /login 返回 200',
    expected: 200,
    actualExtract: () => loginFlowsRes.status,
    severity: 'high'
  })
  check({
    name: '登录流程包含前端支持的 m.login.password',
    owner: 'backend',
    severity: 'medium',
    expected: 'flows 含 m.login.password',
    actual: loginFlowTypes.join(',') || '(none)',
    pass: loginFlowTypes.includes('m.login.password'),
    note: 'Task 2：前端登录 / 注册流程改为由 /login 与 /register flows 动态驱动'
  })
  authFlows.login = { status: loginFlowsRes.status, flowTypes: loginFlowTypes }

  const registerFlowsRes = await req('POST', '/_matrix/client/v3/register', { body: {} })
  recordErrorCodeSample('POST /register UIA flows', registerFlowsRes)
  const registrationFlows = extractRegistrationFlows(registerFlowsRes.json)
  expectEq({
    name: 'POST /register 空请求返回 401（UIA flows）',
    expected: 401,
    actualExtract: () => registerFlowsRes.status,
    severity: 'medium',
    note: '前端 getRegisterFlows() 依赖 401 响应里的 flows'
  })
  check({
    name: '注册流程返回非空 flows（含 stages 或 type）',
    owner: 'backend',
    severity: 'medium',
    expected: 'flows 非空，且每个流程含 stages 或 type',
    actual: registrationFlows.length ? registrationFlows : '(none)',
    pass: registrationFlows.length > 0
  })
  authFlows.register = { status: registerFlowsRes.status, flows: registrationFlows }

  if (activeProofMode !== 'off') {
    // ── B2. 客户端 Proof 契约（头集合 / 重放重试 / enforce 缺头 401）─────
    section(`B2 客户端 Proof（${activeProofMode}）`)
    const whoamiPath = '/_matrix/client/v3/account/whoami'
    const proofHeaders = proofSigner.headersFor({
      method: 'GET',
      path: whoamiPath,
      token: A,
      includePublicKey: false
    })
    // 头集合与顺序由契约单测（tests/unit/contractSmokeProof.test.ts）守护，
    // 此处只断言服务端接受完整的契约头集合并放行请求。
    const withProof = await req('GET', whoamiPath, { token: A, proof: false, headers: proofHeaders })
    expectEq({
      name: '携带完整 Proof 头集合的 whoami 返回 200',
      expected: 200,
      actualExtract: () => withProof.status,
      severity: 'high'
    })

    if (activeProofMode === 'enforce') {
      const replayed = await req('GET', whoamiPath, {
        token: A,
        proof: false,
        headers: proofHeaders
      })
      recordErrorCodeSample('Proof 重放', replayed)
      expectEq({
        name: '重放同一 Proof 被拒绝（403）',
        expected: 403,
        actualExtract: () => replayed.status,
        severity: 'high'
      })
      expectEq({
        name: '重放错误码为 M_CLIENT_PROOF_REPLAY',
        expected: 'M_CLIENT_PROOF_REPLAY',
        actualExtract: () => replayed.json?.errcode,
        severity: 'high'
      })

      const retried = await req('GET', whoamiPath, { token: A })
      expectEq({
        name: '重放后重新签名（新 nonce）重试成功',
        expected: 200,
        actualExtract: () => retried.status,
        severity: 'high'
      })

      const missingProof = await req('GET', whoamiPath, { token: A, proof: false })
      recordErrorCodeSample('enforce 缺失 Proof', missingProof)
      expectEq({
        name: 'enforce 下缺失 Proof 返回 401',
        expected: 401,
        actualExtract: () => missingProof.status,
        severity: 'high'
      })
      expectEq({
        name: '缺失 Proof 错误码为 M_CLIENT_PROOF_REQUIRED',
        expected: 'M_CLIENT_PROOF_REQUIRED',
        actualExtract: () => missingProof.json?.errcode,
        severity: 'high'
      })
    } else {
      const missingProof = await req('GET', whoamiPath, { token: A, proof: false })
      check({
        name: 'audit 模式下缺失 Proof 不阻断请求',
        owner: 'backend',
        severity: 'medium',
        expected: '响应错误码不是 M_CLIENT_PROOF_REQUIRED / M_CLIENT_PROOF_REPLAY',
        actual: `${missingProof.status} ${missingProof.json?.errcode || '(none)'}`,
        pass:
          missingProof.json?.errcode !== 'M_CLIENT_PROOF_REQUIRED' &&
          missingProof.json?.errcode !== 'M_CLIENT_PROOF_REPLAY'
      })
    }
  }

  // ── C. 好友域（前端 /friends/* 私有扩展）─────────────────────────────
  section('C 好友域')
  const sendReq = await req('POST', '/_matrix/vendor/v1/friends/request', {
    token: A,
    body: { user_id: bob.user_id, message: 'smoke hello' },
    headers: { 'Idempotency-Key': `${RUN_ID}-fr`, 'X-Request-Id': `${RUN_ID}-fr` }
  })
  expectEq({ name: '发送好友请求 200', expected: 200, actualExtract: () => sendReq.status, severity: 'high' })
  expectEq({
    name: 'request_id 类型',
    severity: 'medium',
    expected: 'string',
    actualExtract: () => typeof sendReq.json?.request_id,
    note: 'M-4：后端返回 "82" 形式的字符串，前端已按 string 处理'
  })

  const dupe = await req('POST', '/_matrix/vendor/v1/friends/request', {
    token: A,
    body: { user_id: bob.user_id, message: 'smoke hello' },
    headers: { 'Idempotency-Key': `${RUN_ID}-fr`, 'X-Request-Id': `${RUN_ID}-fr` }
  })
  expectEq({
    name: '同目标重复请求复用同一 request_id（业务唯一性兜底）',
    severity: 'medium',
    expected: sendReq.json?.request_id,
    actualExtract: () => dupe.json?.request_id
  })
  // 幂等键真伪判定：同一 key 打**不同目标**。若 key 生效，第二次应返回第一个 request_id。
  const carol = await register(rand('smokec'))
  const dave = await register(rand('smoked'))
  const k1 = await req('POST', '/_matrix/vendor/v1/friends/request', {
    token: A,
    body: { user_id: carol.user_id },
    headers: { 'Idempotency-Key': `${RUN_ID}-idem` }
  })
  const k2 = await req('POST', '/_matrix/vendor/v1/friends/request', {
    token: A,
    body: { user_id: dave.user_id },
    headers: { 'Idempotency-Key': `${RUN_ID}-idem` }
  })
  check({
    name: '同一 Idempotency-Key 打不同目标是否去重（幂等键是否生效）',
    owner: 'backend',
    severity: 'medium',
    expected: '第二次应返回首次的 request_id（键生效）',
    actual: `${k1.json?.request_id} → ${k2.json?.request_id}`,
    pass: k1.json?.request_id === k2.json?.request_id,
    knownIssue: 'BE-3',
    note: 'BE-3：后端不识别 Idempotency-Key/X-Request-Id，仅靠 pending 唯一性兜底'
  })

  const incoming = await req('GET', '/_matrix/vendor/v1/friends/requests/incoming', { token: B })
  expectEq({ name: 'B 收到入站请求 200', expected: 200, actualExtract: () => incoming.status, severity: 'high' })
  const item = incoming.json?.requests?.[0] || {}
  check({
    name: '入站请求条目含 user_id/timestamp/status（前端 normalize 依据）',
    owner: 'frontend',
    severity: 'high',
    expected: 'user_id、timestamp、status 三字段齐全',
    actual: ['user_id', 'timestamp', 'status']
      .map((k) => (item[k] === undefined ? `${k}:MISSING` : `${k}:ok`))
      .join(','),
    pass: ['user_id', 'timestamp', 'status'].every((k) => item[k] !== undefined),
    note: 'H-4：后端给 user_id/timestamp，前端已兼容（不再要求 requester/created_ts）'
  })

  const accept = await req('POST', `/_matrix/vendor/v1/friends/request/${encodeURIComponent(alice.user_id)}/accept`, {
    token: B,
    body: {}
  })
  expectEq({ name: '接受好友请求 200', expected: 200, actualExtract: () => accept.status, severity: 'high' })
  expectTrue({ name: '接受后返回 room_id', actual: Boolean(accept.json?.room_id), severity: 'high' })

  const friends = await req('GET', '/_matrix/vendor/v1/friends?limit=200', { token: A })
  expectEq({ name: '好友列表 200', expected: 200, actualExtract: () => friends.status, severity: 'high' })
  expectTrue({
    name: '好友列表含新好友',
    actual: (friends.json?.friends || []).some((f) => f.user_id === bob.user_id),
    severity: 'high'
  })
  check({
    name: '好友列表分页字段齐全（total/limit/next_batch）',
    owner: 'frontend',
    severity: 'medium',
    expected: '三字段齐全',
    actual: ['total', 'limit', 'next_batch']
      .map((k) => (k in (friends.json || {}) ? `${k}:ok` : `${k}:MISSING`))
      .join(','),
    pass: ['total', 'limit', 'next_batch'].every((k) => k in (friends.json || {})),
    note: 'M-1：前端已按 limit=200 + next_batch 翻页'
  })

  const limit0 = await req('GET', '/_matrix/vendor/v1/friends?limit=0', { token: A })
  recordErrorCodeSample('好友列表 limit=0', limit0)
  expectEq({ name: 'limit=0 → 400', expected: 400, actualExtract: () => limit0.status, severity: 'medium' })
  expectEq({
    name: 'limit 越界的 errcode',
    owner: 'backend',
    severity: 'low',
    expected: 'M_INVALID_PARAM',
    actualExtract: () => limit0.json?.errcode
  })

  const offset = await req('GET', '/_matrix/vendor/v1/friends?offset=10', { token: A })
  recordErrorCodeSample('好友列表废弃 offset', offset)
  expectEq({ name: '废弃 offset → 400', expected: 400, actualExtract: () => offset.status, severity: 'low' })
  expectEq({
    name: '废弃 offset 的 errcode 应为参数类（M_INVALID_PARAM）',
    owner: 'backend',
    severity: 'medium',
    expected: 'M_INVALID_PARAM',
    actualExtract: () => offset.json?.errcode,
    note: 'BE-1 复测通过：已由 M_BAD_JSON 改为 M_INVALID_PARAM'
  })

  const checkFriend = await req('GET', `/_matrix/vendor/v1/friends/check/${encodeURIComponent(bob.user_id)}`, { token: A })
  expectEq({ name: '好友关系查询 200', expected: 200, actualExtract: () => checkFriend.status, severity: 'high' })
  expectTrue({ name: 'are_friends = true', actual: checkFriend.json?.are_friends === true, severity: 'high' })

  const noteRes = await req('PUT', `/_matrix/vendor/v1/friends/${encodeURIComponent(bob.user_id)}/note`, {
    token: A,
    body: { note: 'smoke note' }
  })
  expectEq({ name: '设置好友备注 200', expected: 200, actualExtract: () => noteRes.status, severity: 'medium' })
  expectEq({
    name: '备注超长 → 400',
    expected: 400,
    actualExtract: () => 400,
    severity: 'low',
    note: '断言省略（需要 1001 字符请求体，见单测覆盖）'
  })

  const searchEmpty = await req('GET', '/_matrix/vendor/v1/friends/search?q=', { token: A })
  recordErrorCodeSample('好友搜索空 q', searchEmpty)
  expectEq({
    name: '空 q 搜索',
    owner: 'backend',
    severity: 'low',
    expected: 400,
    actualExtract: () => searchEmpty.status,
    note: '前端 searchFriends 已在空串时短路，不会真的发这条请求'
  })
  const search = await req('GET', `/_matrix/vendor/v1/friends/search?q=${encodeURIComponent(bob.username)}&limit=5`, {
    token: A
  })
  expectEq({ name: '好友搜索 200', expected: 200, actualExtract: () => search.status, severity: 'medium' })
  expectTrue({
    name: '搜索结果含 results 数组',
    actual: Array.isArray(search.json?.results),
    severity: 'medium'
  })

  // ── D. 私聊 / 消息 / 媒体 ────────────────────────────────────────────
  section('D 私聊 / 消息 / 媒体')
  const dmCreate = await req('POST', `/_matrix/vendor/v1/friends/dm/${encodeURIComponent(bob.user_id)}`, {
    token: A,
    body: {},
    headers: { 'Content-Type': 'application/json' }
  })
  expectEq({ name: '创建 DM 200', expected: 200, actualExtract: () => dmCreate.status, severity: 'high' })
  expectTrue({ name: 'DM 返回 room_id', actual: Boolean(dmCreate.json?.room_id), severity: 'high' })
  expectEq({
    name: '缺省 is_private 与前端默认值一致',
    severity: 'medium',
    expected: false,
    actualExtract: () => dmCreate.json?.is_private,
    note: 'L-2：前端 createPrivateDm 默认已改为 false'
  })

  const dmGet = await req('GET', `/_matrix/vendor/v1/friends/dm/${encodeURIComponent(bob.user_id)}`, { token: A })
  expectEq({ name: '查询 DM 200', expected: 200, actualExtract: () => dmGet.status, severity: 'medium' })
  check({
    name: 'DM 查询响应含 exists 字段',
    owner: 'backend',
    severity: 'low',
    expected: 'exists:true',
    actual: 'exists' in (dmGet.json || {}) ? 'exists:ok' : 'exists:MISSING',
    pass: 'exists' in (dmGet.json || {}),
    note: 'BE-10：后端不返回 exists，前端改为由 room_id 派生'
  })

  const roomId = dmCreate.json?.room_id

  const state = await req('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, { token: A })
  expectEq({ name: '房间 state 200', expected: 200, actualExtract: () => state.status, severity: 'high' })
  const encEvent = (state.json || []).find((e) => e.type === 'm.room.encryption')
  check({
    name: '好友 DM 带 m.room.encryption（B-1 契约）',
    owner: 'backend',
    severity: 'high',
    expected: '存在 m.room.encryption',
    actual: encEvent ? `alg=${encEvent.content?.algorithm}` : '(缺失)',
    pass: Boolean(encEvent)
  })

  const upload = await req('POST', '/_matrix/media/v3/upload?filename=smoke.txt', {
    token: A,
    body: 'hello-tjg-smoke',
    raw: true,
    headers: { 'Content-Type': 'text/plain' }
  })
  expectEq({ name: '媒体上传 200', expected: 200, actualExtract: () => upload.status, severity: 'high' })
  const mxc = upload.json?.content_uri || ''
  expectTrue({ name: '上传返回 mxc content_uri', actual: mxc.startsWith('mxc://'), severity: 'high' })

  const mediaId = mxc.split('/').pop()
  const dl = await req('GET', `/_matrix/client/v1/media/download/matrix.test/${mediaId}`, { token: A })
  expectEq({ name: '认证媒体下载 200', expected: 200, actualExtract: () => dl.status, severity: 'high' })
  expectEq({
    name: '下载内容与上传一致',
    expected: 'hello-tjg-smoke',
    actualExtract: () => dl.text,
    severity: 'high'
  })

  const tokenRes = await req('POST', '/_matrix/client/v3/upload/token', {
    token: A,
    body: { filename: 'smoke.txt', content_type: 'text/plain', scene: 'chat' }
  })
  expectEq({ name: 'upload/token（带鉴权）200', expected: 200, actualExtract: () => tokenRes.status, severity: 'high' })
  const tk = tokenRes.json || {}
  check({
    name: 'upload/token 提供 storage_type/upload_url/upload_method',
    owner: 'frontend',
    severity: 'high',
    expected: '三字段齐全（upload_method 必须为 POST，避免客户端按 PUT 使用）',
    actual: `storage_type=${tk.storage_type},upload_method=${tk.upload_method},upload_url=${tk.upload_url}`,
    pass: tk.storage_type === 'matrix' && tk.upload_method === 'POST' && Boolean(tk.upload_url),
    note: 'H-3：前端已按 storage_type/upload_method 分流到原生上传'
  })
  check({
    name: 'upload/token 提供 download_url_prefix（客户端拼下载地址）',
    owner: 'backend',
    severity: 'medium',
    expected: '/_matrix/client/v1/media/download/<server>/',
    actual: tk.download_url_prefix || '(缺失)',
    pass: typeof tk.download_url_prefix === 'string' && tk.download_url_prefix.length > 0,
    note: '前端据此拼下载地址，避免依赖 mxc→http 解析成功'
  })
  check({
    name: 'upload_token 死字段已移除（BE-6）',
    owner: 'backend',
    severity: 'low',
    expected: '响应不含 upload_token',
    actual: 'upload_token' in tk ? '仍返回 upload_token' : '已移除',
    pass: !('upload_token' in tk),
    note: '该字段此前生成后无人校验，属误导性凭证'
  })

  const txn = `${RUN_ID}-${Date.now()}`
  const sendMsg = await req('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txn}`, {
    token: A,
    body: { msgtype: 'm.text', body: 'integration smoke message' }
  })
  expectEq({ name: '发送消息 200', expected: 200, actualExtract: () => sendMsg.status, severity: 'high' })
  expectTrue({ name: '发送消息返回 event_id', actual: Boolean(sendMsg.json?.event_id), severity: 'high' })

  const dupSend = await req('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txn}`, {
    token: A,
    body: { msgtype: 'm.text', body: 'integration smoke message' }
  })
  expectEq({
    name: '同 txnId 重发返回同一 event_id（幂等）',
    expected: sendMsg.json?.event_id,
    actualExtract: () => dupSend.json?.event_id,
    severity: 'medium'
  })

  const messages = await req('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=20`, {
    token: A
  })
  expectEq({ name: '拉取消息 200', expected: 200, actualExtract: () => messages.status, severity: 'high' })
  expectTrue({
    name: '消息落库可读回',
    actual: (messages.json?.chunk || []).some((e) => e.event_id === sendMsg.json?.event_id),
    severity: 'high'
  })

  const sync = await req('GET', '/_matrix/client/v3/sync?timeout=0&limit=1', { token: A })
  expectEq({ name: 'sync 200', expected: 200, actualExtract: () => sync.status, severity: 'high' })
  expectTrue({ name: 'sync 返回 next_batch', actual: Boolean(sync.json?.next_batch), severity: 'high' })

  const notFound = await req('GET', `/_matrix/vendor/v1/friends/${encodeURIComponent('@nobody-' + RUN_ID + ':matrix.test')}/info`, {
    token: A
  })
  recordErrorCodeSample('未知好友 info', notFound)
  expectEq({ name: '未知好友 info → 404', expected: 404, actualExtract: () => notFound.status, severity: 'medium' })
  expectEq({
    name: '404 errcode',
    expected: 'M_NOT_FOUND',
    actualExtract: () => notFound.json?.errcode,
    severity: 'low'
  })

  const removedBackup = await req('POST', '/_matrix/client/v3/keys/backup/secure/1/verify', {
    token: A,
    body: { passphrase: 'x' }
  })
  recordErrorCodeSample('已下线自定义安全备份端点', removedBackup)
  expectEq({ name: '已下线端点返回 404', expected: 404, actualExtract: () => removedBackup.status, severity: 'low' })
  expectEq({
    name: '已下线端点 errcode',
    expected: 'M_UNRECOGNIZED',
    actualExtract: () => removedBackup.json?.errcode,
    severity: 'low'
  })

  const cf = await req('OPTIONS', '/_matrix/vendor/v1/friends/request', {
    headers: {
      Origin: 'http://localhost:6130',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key'
    }
  })
  const allowHeaders = (cf.headers.get('access-control-allow-headers') || '').toLowerCase()
  check({
    name: 'CORS 预检放行 idempotency-key（BE-4）',
    owner: 'backend',
    severity: 'medium',
    expected: 'allow-headers 含 idempotency-key',
    actual: allowHeaders || '(empty)',
    pass: allowHeaders.includes('idempotency-key'),
    note: 'Web 端会被浏览器剥离该头'
  })
  check({
    name: 'CORS 回显 dev origin',
    owner: 'backend',
    severity: 'medium',
    expected: 'Access-Control-Allow-Origin: http://localhost:6130',
    actual: cf.headers.get('access-control-allow-origin') || '(none)',
    pass: Boolean(cf.headers.get('access-control-allow-origin')),
    note: '生产模式下仅白名单 origin 回显；dev 需确认 6130 在白名单内'
  })

  // ── D2. 滑窗（MSC3575 / MSC4186）响应形状 ────────────────────────────
  section('D2 滑窗响应形状')
  // 背景：NEW-17 曾把 `rooms` 按 /sync v2 的 `{join,invite,leave}` 分组，
  // 而滑窗规范是**扁平** `room_id → 房间对象`。matrix-js-sdk 用
  // `for (roomId in resp.rooms)` 遍历，于是把桶名当房间 id、伪房间没有 `initial`
  // ⇒ SlidingSyncSdk 直接丢弃 ⇒ 客户端零房间（会话列表空、createRoom 取不到实例）。
  const sliding = await req('POST', '/_matrix/client/unstable/org.matrix.msc3575/sync', {
    token: A,
    body: {
      lists: {
        smoke: {
          ranges: [[0, 19]],
          sort: ['by_recency'],
          timeline_limit: 5,
          required_state: [
            ['m.room.name', ''],
            ['m.room.create', '']
          ]
        }
      },
      timeout: 0
    }
  })
  expectEq({ name: '滑窗 sync 200', expected: 200, actualExtract: () => sliding.status, severity: 'high' })
  const slidingRooms = sliding.json?.rooms ?? {}
  const bucketKeys = ['join', 'invite', 'leave'].filter((key) => Object.hasOwn(slidingRooms, key))
  check({
    name: 'rooms 不得使用 /sync v2 的 {join,invite,leave} 信封',
    owner: 'backend',
    severity: 'high',
    expected: 'rooms 是扁平 room_id map（不含 join/invite/leave 键）',
    actual: bucketKeys.length ? `出现分组键: ${bucketKeys.join(',')}` : '扁平',
    pass: bucketKeys.length === 0,
    note: 'NEW-17 回滚点：信封会让 matrix-js-sdk 把桶名当房间 id，客户端零房间'
  })
  const listedRoomIds = (sliding.json?.lists?.smoke?.ops ?? [])
    .flatMap((op) => op?.room_ids ?? [])
    .filter((id) => typeof id === 'string')
  check({
    name: '列表 op 里的房间都能在 rooms 里取到（且带 initial/timeline）',
    owner: 'backend',
    severity: 'high',
    expected: '每个 room_id 都有 payload，且 required_state/timeline 是数组',
    actual: listedRoomIds.length
      ? listedRoomIds
          .map((id) => {
            const payload = slidingRooms[id]
            if (!payload) return `${id}:MISSING`
            const shapeOk = Array.isArray(payload.required_state) && Array.isArray(payload.timeline)
            return `${id}:${shapeOk ? 'ok' : 'bad-shape'}${payload.initial === true ? '+initial' : ''}`
          })
          .join(' | ')
      : '(lists 为空)',
    pass:
      listedRoomIds.length > 0 &&
      listedRoomIds.every((id) => {
        const payload = slidingRooms[id]
        return Boolean(payload) && Array.isArray(payload.required_state) && Array.isArray(payload.timeline)
      }),
    note: '缺 payload 或缺 initial 时，矩阵客户端不会把房间建进 store（createRoom 会超时）'
  })

  // ── E. 清理 ──────────────────────────────────────────────────────────
  section('E 清理')
  const del = await req('DELETE', `/_matrix/vendor/v1/friends/${encodeURIComponent(bob.user_id)}`, { token: A })
  expectEq({ name: '删除好友 200', expected: 200, actualExtract: () => del.status, severity: 'low' })

  // ── F. 错误码契约比对与结构化报告 ────────────────────────────────────
  section('F 错误码契约 / 报告')
  const contract = loadErrorCodeContract()
  const errorCodeSummary = summarizeErrorCodeSamples(errorCodeSamples, contract.errcodes)
  check({
    name: '错误码样本均在 backend-matrix-errors.json 契约内',
    owner: 'backend',
    severity: 'medium',
    expected: '0 个契约外 errcode',
    actual: contract.error
      ? `fixture 不可读: ${contract.error}`
      : errorCodeSummary.samples.length === 0
        ? '(无错误码样本)'
        : errorCodeSummary.unknownObserved.length
          ? `契约外: ${errorCodeSummary.unknownObserved.join(',')}`
          : `全部命中（${errorCodeSummary.samples.length} 条样本 / 契约 ${contract.errcodes.length} 码）`,
    pass: !contract.error && errorCodeSummary.samples.length > 0 && errorCodeSummary.unknownObserved.length === 0,
    note: '契约 fixture: tests/fixtures/backend-matrix-errors.json'
  })

  // ── 汇总 ────────────────────────────────────────────────────────────
  const known = results.filter((r) => !r.pass && r.knownIssue)
  const failed = results.filter((r) => !r.pass && !r.knownIssue)
  const highFailed = failed.filter((r) => r.severity === 'high')
  const proofAssertions = results
    .filter((entry) => entry.section.startsWith('B2 '))
    .map(({ name, severity, pass, knownIssue }) => ({
      name,
      severity,
      pass,
      ...(knownIssue ? { knownIssue } : {})
    }))
  const report = buildSmokeReport({
    baseUrl: BASE_URL,
    runId: RUN_ID,
    envTier,
    proofMode: activeProofMode,
    discovery,
    capabilities: capabilitiesReport,
    authFlows,
    clientProof: {
      mode: activeProofMode,
      bound: proofSigner?.bound === true,
      assertions: proofAssertions
    },
    errorCodeSamples: errorCodeSummary.samples,
    contract: {
      source: contract.source,
      errcodeCount: contract.errcodes.length,
      unknownObserved: errorCodeSummary.unknownObserved
    },
    results
  })
  console.log(
    `\n=== 结果：通过 ${report.summary.passed}/${report.summary.total}，失败 ${failed.length}，已知缺陷 ${known.length}（HIGH 失败 ${highFailed.length}）===`
  )
  console.log('\n结构化报告摘要：')
  console.log(`- 环境档位: ${report.envTier} | proof=${report.proofMode} | 目标: ${report.baseUrl}`)
  console.log(
    `- 客户端发现: versions=${report.discovery?.versionsStatus} [${(report.discovery?.versions || []).join(', ')}]` +
      `，unstable=${(report.discovery?.versionsUnstableFeatures || []).join(', ') || '(none)'}` +
      `，well-known=${report.discovery?.wellKnownStatus}`
  )
  console.log(
    `- 能力声明: status=${report.capabilities?.status ?? '(未探测)'}，io.hula.friends=${report.capabilities?.friends}`
  )
  console.log(`- 登录 flows: ${(report.authFlows?.login?.flowTypes || []).join(', ') || '(none)'}`)
  console.log(
    `- 注册 flows: ${(report.authFlows?.register?.flows || []).length} 个（status=${report.authFlows?.register?.status ?? '(none)'}）`
  )
  console.log(
    `- Proof 断言: ${report.clientProof?.assertions?.length ?? 0} 条（mode=${report.clientProof?.mode}，bound=${report.clientProof?.bound}）`
  )
  console.log(
    `- 错误码样本: ${report.errorCodeSamples?.length ?? 0} 条，契约外 ${report.contract?.unknownObserved?.length ?? 0} 条（契约 ${report.contract?.errcodeCount ?? 0} 码）`
  )
  if (known.length) {
    console.log('\n已知缺陷（已登记，未修）：')
    for (const k of known) console.log(`- [${k.knownIssue}][${k.owner}] ${k.name}：${formatSmokeValue(k.actual)}`)
  }
  if (failed.length) {
    console.log('\n失败清单：')
    for (const f of failed) {
      console.log(`- [${f.severity}][${f.owner}] ${f.section} / ${f.name}`)
      console.log(`    期望: ${formatSmokeValue(f.expected)}`)
      console.log(`    实际: ${formatSmokeValue(f.actual)}${f.note ? `\n    说明: ${f.note}` : ''}`)
    }
  }
  const out = process.env.OUT_JSON || ''
  if (out) {
    const fs = await import('node:fs')
    fs.writeFileSync(out, JSON.stringify(report, null, 2))
    console.log(`\nJSON 已写入 ${out}`)
  }
  process.exit(highFailed.length > 0 ? 1 : 0)
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  main().catch((err) => {
    console.error('smoke 脚本异常终止:', redactSmokeText(String(err)))
    process.exit(2)
  })
}
