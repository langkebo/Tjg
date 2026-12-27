// biome-ignore-all lint/suspicious/noConsole: This CLI script intentionally writes progress to the terminal.
/**
 * Guard: 禁止用 message 文本匹配判断 Matrix 错误码 / HTTP 状态 / 后端原因。
 *
 * 背景（2026-12-27 错误码契约单一映射 P0）：
 * Matrix 错误的唯一分类入口是 `@/common/errors` 的 `toAppError()`，
 * 判定必须读取结构化字段：`isMatrixErrcode(err, 'M_...')`、`isHttpStatusError(err, 404)`、
 * `isErrorReason(err, '...')`。历史写法 `msg.includes('M_ROOM_IN_USE')`、`message.includes('403')`、
 * `err?.error?.includes('already')` 既脆弱又会把真实错误归错类，必须阻止回潮。
 *
 * 判据：`src/**` 的 `.ts/.tsx/.vue` 文件（排除测试），命中任一规则且不在该规则白名单内 ⇒ 违规。
 *   - `errcode-substring`        ：`.includes/.match/...` 字符串字面量含 Matrix errcode（M_XXX / 契约清单）
 *   - `http-status-substring`    ：`.includes('403')` 等以字符串字面量匹配 HTTP 状态码
 *   - `message-reason-substring` ：消息/错误文本（message/msg/err.message/err.error 等）匹配后端原因短语
 *
 * 明确不视为违规：非错误文本检查（本地路径、传输层网络错误、Tauri 命令提示等）与结构化判定。
 *
 * Exit code:
 *   0  无违规
 *   1  存在白名单外的 message 文本错误码匹配
 *   2  环境/自检异常（扫描目录不存在，或扫描到的源文件数不足基数断言）
 *
 * Usage:
 *   node scripts/check-matrix-error-codes.mjs            human-readable
 *   node scripts/check-matrix-error-codes.mjs --json     machine-readable
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = (() => {
  try {
    return fileURLToPath(new URL('.', import.meta.url))
  } catch {
    // 在 vitest（非 file: scheme 的 import.meta.url）下求值会抛错 —— 回退到 cwd，
    // 让本模块可被单测 import 而不炸在顶层。
    return process.cwd()
  }
})()
const repoRoot = resolve(scriptDir, '..')
const scanRoot = resolve(repoRoot, 'src')

/** 规则表：每条规则各自持有白名单（`Map<相对路径, 理由>`）。 */
export const RULES = {
  'errcode-substring': {
    hint: '改用 @/common/errors 的 isMatrixErrcode(err, ...) 或 toAppError(err)',
    allowlist: new Map()
  },
  'http-status-substring': {
    hint: '改用 @/common/errors 的 isHttpStatusError(err, 404) 等结构化判定',
    allowlist: new Map()
  },
  'message-reason-substring': {
    hint: '改用 isMatrixErrcode / isHttpStatusError / isErrorReason 读取 errcode / httpStatus / error 字段',
    allowlist: new Map([
      ['src/utils/PathUtil.ts', '本地文件路径校验错误（Tauri fs），非 Matrix 错误码']
    ])
  }
}

export const RULE_IDS = Object.keys(RULES)

const EXT = /\.(ts|tsx|vue)$/
const SKIP_DIR = new Set(['node_modules', 'dist', 'coverage', '__tests__'])

/** 通用 Matrix errcode 形态（M_FORBIDDEN / M_ROOM_IN_USE ...） */
const MATRIX_ERRCODE_RE = /\bM_[A-Z][A-Z0-9_]+\b/

/** 从契约 fixture 读取后端 errcode 清单（含非 M_ 前缀的自定义码）。 */
function loadFixtureErrcodes() {
  try {
    const fixturePath = resolve(repoRoot, 'tests/fixtures/backend-matrix-errors.json')
    const parsed = JSON.parse(readFileSync(fixturePath, 'utf8'))
    const codes = (parsed?.errors ?? [])
      .map((row) => row?.errcode)
      .filter((code) => typeof code === 'string' && code.length > 0)
    return new Set(codes)
  } catch {
    return new Set()
  }
}

const FIXTURE_ERRCODES = loadFixtureErrcodes()

/** 仅由 HTTP 状态码构成的字面量，例如 '403'、'404'、'429'。 */
const HTTP_STATUS_LITERAL_RE = /^\s*[45]\d{2}\s*$/

/** 后端/前端原因短语（小写），只用于识别「错误消息文本匹配」这一类反模式。 */
const REASON_PHRASES = [
  'must be a member',
  'already in use',
  'already joined',
  'already in room',
  'rate limited',
  'invalid password',
  'position token',
  'expired position',
  'invalid or expired position',
  'forbidden',
  'already',
  'not initialized',
  'unavailable',
  'unsupported',
  '不可用'
]

/** message/err 风格的错误文本接收者（如 `errMsg`、`err?.message`、`err.error`、`String(err)`）。 */
const MESSAGE_RECEIVER_RE =
  /(?:^|[^\w$])(?:message|msg|errmsg|errmessage|errormessage|errcode|errorcode|string\(\s*(?:err|error)\s*\))(?:[^\w$]|$)|(?:err|error)\s*(?:\?\.|\.)\s*(?:message|error)\b/i

/**
 * `.includes('...')` 等字符串子串匹配调用：捕获接收者与字符串字面量。
 *
 * 已知盲区（按行扫描）：只拦单行内的字面量匹配，不覆盖跨行调用、变量/模板拼接、
 * 正则动态构造（如 `message.includes(prefix + code)`）；这类形态仍需代码评审把关。
 */
const TEXT_MATCH_CALL_RE =
  /([^;=\n]+?)\s*(?:\?\.)?\.(?:includes|startsWith|endsWith|indexOf|lastIndexOf|match|search)\s*\(\s*(['"`])((?:\\.|(?!\2).)*)\2/g

function matchesErrcodeLiteral(literal) {
  if (typeof literal !== 'string' || literal.length === 0) return false
  if (MATRIX_ERRCODE_RE.test(literal)) return true
  for (const code of FIXTURE_ERRCODES) {
    if (literal.includes(code)) return true
  }
  return false
}

function matchesReasonLiteral(literal) {
  if (typeof literal !== 'string' || literal.length === 0) return false
  const lower = literal.toLowerCase()
  return REASON_PHRASES.some((phrase) => lower.includes(phrase))
}

function isMessageLikeReceiver(receiver) {
  return MESSAGE_RECEIVER_RE.test(String(receiver ?? '').trim())
}

/** 是否为测试/生成物（不参与扫描） */
export function isExcludedSource(relPath) {
  return /\.(test|spec)\./.test(relPath)
}

/**
 * 纯函数：在一份源码文本里找出每条规则的命中行号。
 *
 * @param {string} text 源码全文
 * @returns {Record<string, number[]>} 规则 id → 命中行号（1-based）
 */
export function scanSourceText(text) {
  const result = {}
  for (const id of RULE_IDS) result[id] = []
  const lines = String(text ?? '').split('\n')
  lines.forEach((line, idx) => {
    if (!line.includes('.')) return
    TEXT_MATCH_CALL_RE.lastIndex = 0
    let match = TEXT_MATCH_CALL_RE.exec(line)
    while (match) {
      const receiver = match[1] ?? ''
      const literal = match[3] ?? ''
      const lineNo = idx + 1
      const hitErrcode = matchesErrcodeLiteral(literal)
      if (hitErrcode && !result['errcode-substring'].includes(lineNo)) {
        result['errcode-substring'].push(lineNo)
      }
      if (!hitErrcode && HTTP_STATUS_LITERAL_RE.test(literal) && !result['http-status-substring'].includes(lineNo)) {
        result['http-status-substring'].push(lineNo)
      }
      if (
        !hitErrcode &&
        isMessageLikeReceiver(receiver) &&
        matchesReasonLiteral(literal) &&
        !result['message-reason-substring'].includes(lineNo)
      ) {
        result['message-reason-substring'].push(lineNo)
      }
      match = TEXT_MATCH_CALL_RE.exec(line)
    }
  })
  return result
}

/**
 * 纯函数：对一批源码文件套用规则与白名单。
 *
 * @param {Array<{path: string, content: string}>} sources 相对仓库根的路径 + 全文
 * @returns {{ violations: Array<object>, staleAllowlist: Array<object>, scannedFiles: number, findings: Array<object> }}
 */
export function evaluateErrorCodeMatches(sources) {
  const findings = []
  const scannedFiles = []
  const seen = new Map(RULE_IDS.map((id) => [id, new Set()]))

  for (const source of sources ?? []) {
    const relPath = String(source?.path ?? '')
    if (!relPath || isExcludedSource(relPath)) continue
    scannedFiles.push(relPath)

    const perRule = scanSourceText(source?.content ?? '')
    for (const id of RULE_IDS) {
      if (perRule[id].length === 0) continue
      seen.get(id).add(relPath)
      findings.push({ file: relPath, ruleId: id, lines: perRule[id], approved: RULES[id].allowlist.has(relPath) })
    }
  }

  const violations = findings
    .filter((f) => !f.approved)
    .sort((a, b) => a.file.localeCompare(b.file) || a.ruleId.localeCompare(b.ruleId))

  const staleAllowlist = []
  for (const id of RULE_IDS) {
    for (const file of RULES[id].allowlist.keys()) {
      if (!seen.get(id).has(file)) staleAllowlist.push({ file, ruleId: id })
    }
  }

  return { violations, staleAllowlist, scannedFiles: scannedFiles.length, findings }
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (SKIP_DIR.has(entry)) continue
      walk(full, out)
    } else if (EXT.test(entry)) {
      out.push(full)
    }
  }
  return out
}

function fail(message, emitJson) {
  if (emitJson) console.log(JSON.stringify({ error: message }, null, 2))
  else console.error(`[check-matrix-error-codes] ${message}`)
  process.exit(2)
}

async function main() {
  const emitJson = process.argv.includes('--json')

  try {
    statSync(scanRoot)
  } catch {
    fail(`扫描根目录不存在: ${scanRoot}`, emitJson)
  }

  const allFiles = walk(scanRoot)
  if (allFiles.length === 0) {
    fail(`扫描到 0 个源文件（${scanRoot}）—— 拒绝以「通过」收场`, emitJson)
  }

  const sources = []
  for (const file of allFiles) {
    const rel = relative(repoRoot, file).split(sep).join('/')
    if (isExcludedSource(rel)) continue
    try {
      sources.push({ path: rel, content: readFileSync(file, 'utf8') })
    } catch {
      // 读不到就跳过（仍以成功读取的文件集为准，且下面有基数断言）
    }
  }

  // 基数断言：必须真的读到一批源码，否则「没有违规」可能只是没读到
  if (sources.length < 100) {
    fail(`仅读到 ${sources.length} 个源文件（预期 ≥100）—— 拒绝以「通过」收场`, emitJson)
  }

  const { violations, staleAllowlist, scannedFiles, findings } = evaluateErrorCodeMatches(sources)

  if (emitJson) {
    console.log(JSON.stringify({ scannedFiles, violations, staleAllowlist, findings }, null, 2))
  } else {
    const approvedCount = findings.length - violations.length
    console.log(`扫描源文件: ${scannedFiles}`)
    console.log(`命中规则的（文件,规则）对: ${findings.length}（白名单内 ${approvedCount}）`)
    for (const id of RULE_IDS) {
      const rule = RULES[id]
      console.log(`  ${id}: 白名单 ${rule.allowlist.size} 项 | 命中 ${findings.filter((f) => f.ruleId === id).length} 项`)
    }
    if (staleAllowlist.length > 0) {
      console.log(`\n提示：白名单中 ${staleAllowlist.length} 项已无匹配（可考虑移除）:`)
      for (const item of staleAllowlist) console.log(`  - [${item.ruleId}] ${item.file}`)
    }
  }

  if (violations.length > 0) {
    if (!emitJson) {
      console.error(`\nERROR: ${violations.length} 处基于 message 文本的错误码/状态/原因匹配:`)
      for (const v of violations) {
        console.error(`  [${v.ruleId}] ${v.file}:${v.lines.join(',')}`)
        console.error(`      ${RULES[v.ruleId].hint}`)
      }
      console.error(
        '请改用 @/common/errors 的 toAppError / isMatrixErrcode / isHttpStatusError / isErrorReason 做结构化判定。'
      )
      console.error(
        '若确属非 Matrix 的非错误文本检查，请在 scripts/check-matrix-error-codes.mjs 对应规则的 allowlist 中附带理由后加入。'
      )
    }
    process.exit(1)
  }

  if (!emitJson) console.log('\nOK: 未发现基于 message 文本的错误码匹配')
  process.exit(0)
}

const isDirectRun = (() => {
  try {
    return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (isDirectRun) {
  main().catch((err) => {
    console.error('[check-matrix-error-codes] unexpected error', err)
    process.exit(2)
  })
}
