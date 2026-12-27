#!/usr/bin/env node
/**
 * Repo secret hygiene guard: scan git-tracked files for committable secrets.
 *
 * Path rules:
 * - certificate / keystore extensions: .p8 .p12 .pfx .jks .keystore .mobileprovision
 * - keystore.properties
 * - dotenv files other than *.example (.env.example / .env.macos-signing.example stay tracked)
 *
 * Content rules (binary files and gitlinks are skipped):
 * - PEM private key headers (shared `PEM_PRIVATE_KEY_HEADER` from buildSecretScan)
 * - private JWK fields (quoted `d` value next to JWK metadata; EC/OKP/RSA)
 *
 * Tracked files that exist in the index but cannot be read from the working
 * tree are reported and fail the scan (fail-closed) instead of being skipped.
 *
 * Only file paths and rule ids are printed; matched content is never echoed.
 *
 * Usage:
 *   node scripts/check-repo-secrets.mjs [--root <repo-dir>]
 *
 * Exit codes:
 *   0 no findings
 *   1 forbidden secret-like tracked file(s) found
 *   2 environment error (git ls-files failed, no tracked files, or unreadable
 *     tracked file)
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findJwkPrivateKeyLine, PEM_PRIVATE_KEY_HEADER } from '../build/buildSecretScan.mjs'

const SCRIPT_REPO_ROOT = (() => {
  try {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  } catch {
    return process.cwd()
  }
})()

const CERT_OR_KEYSTORE_EXT = /\.(?:p8|p12|pfx|jks|keystore|mobileprovision)$/i
const DOTENV_FILE = /^\.env(?:\..*)?$/
const DOTENV_EXAMPLE = /\.example$/i

export const RULES = {
  'private-key-header': { kind: 'content', matches: (text) => PEM_PRIVATE_KEY_HEADER.test(text) },
  'jwk-private-key': { kind: 'content', matches: (text) => findJwkPrivateKeyLine(text) > 0 },
  'certificate-or-keystore-file': {
    kind: 'path',
    matches: (rel) => CERT_OR_KEYSTORE_EXT.test(path.posix.basename(rel))
  },
  'keystore-properties': { kind: 'path', matches: (rel) => path.posix.basename(rel) === 'keystore.properties' },
  'env-file': {
    kind: 'path',
    matches: (rel) => {
      const base = path.posix.basename(rel)
      return DOTENV_FILE.test(base) && !DOTENV_EXAMPLE.test(base)
    }
  }
}

export const ALLOWLIST = [
  {
    file: 'src/services/matrix/network/__tests__/fixtures/tjg-client-proof-v1-vectors.json',
    rule: 'jwk-private-key',
    reason: 'TJG-Client-Proof v1 共享固定测试向量：文件内注明测试私钥仅用于 fixture，不得用于任何部署环境'
  }
]

function looksBinary(buffer) {
  const limit = Math.min(buffer.length, 8000)
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true
  }
  return false
}

/**
 * @param {string} root
 * @param {string} rel
 * @returns {{ kind: 'text', text: string } | { kind: 'skip' } | { kind: 'unreadable' }}
 */
function readTrackedFile(root, rel) {
  const full = path.join(root, rel)
  let stat
  try {
    stat = fs.statSync(full)
  } catch {
    return { kind: 'unreadable' }
  }
  // Gitlinks (submodules) appear in `git ls-files` as directory paths.
  if (stat.isDirectory()) return { kind: 'skip' }
  let buffer
  try {
    buffer = fs.readFileSync(full)
  } catch {
    return { kind: 'unreadable' }
  }
  if (looksBinary(buffer)) return { kind: 'skip' }
  return { kind: 'text', text: buffer.toString('utf8') }
}

function allowlistKey(file, rule) {
  return `${file}::${rule}`
}

/**
 * @param {{ root: string, trackedFiles: string[] }} input
 * @returns {{
 *   findings: Array<{ file: string, rule: string }>,
 *   violations: Array<{ file: string, rule: string }>,
 *   staleAllowlist: Array<{ file: string, rule: string, reason: string }>,
 *   unreadable: string[],
 *   scannedFiles: number
 * }}
 */
export function scanRepoTrackedFiles({ root, trackedFiles }) {
  const findings = []
  const unreadable = []
  const fileList = trackedFiles ?? []

  for (const rawRel of fileList) {
    const rel = String(rawRel).replace(/\\/g, '/')
    let pathRuleHit = false
    for (const [id, rule] of Object.entries(RULES)) {
      if (rule.kind !== 'path') continue
      if (!rule.matches(rel)) continue
      findings.push({ file: rel, rule: id })
      pathRuleHit = true
    }
    if (pathRuleHit) continue

    const read = readTrackedFile(root, rel)
    if (read.kind === 'unreadable') {
      unreadable.push(rel)
      continue
    }
    if (read.kind === 'skip') continue
    for (const [id, rule] of Object.entries(RULES)) {
      if (rule.kind !== 'content') continue
      if (rule.matches(read.text)) findings.push({ file: rel, rule: id })
    }
  }

  const violations = []
  const matchedAllowlist = new Set()
  for (const finding of findings) {
    const allowed = ALLOWLIST.some((entry) => entry.file === finding.file && entry.rule === finding.rule)
    if (allowed) matchedAllowlist.add(allowlistKey(finding.file, finding.rule))
    else violations.push(finding)
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule))
  unreadable.sort()
  const staleAllowlist = ALLOWLIST.filter((entry) => !matchedAllowlist.has(allowlistKey(entry.file, entry.rule)))

  return { findings, violations, staleAllowlist, unreadable, scannedFiles: fileList.length }
}

/**
 * @param {string} root
 * @returns {string[]}
 */
export function listTrackedFiles(root) {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  return output.split('\0').filter(Boolean)
}

function parseArgs(argv) {
  const rootFlag = argv.indexOf('--root')
  if (rootFlag >= 0) {
    const value = argv[rootFlag + 1]
    if (!value) throw new Error('--root requires a directory')
    return { root: path.resolve(value) }
  }
  return { root: SCRIPT_REPO_ROOT }
}

function main() {
  let root
  try {
    root = parseArgs(process.argv.slice(2)).root
  } catch (error) {
    process.stderr.write(`repo-secret-scan: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }

  let trackedFiles
  try {
    trackedFiles = listTrackedFiles(root)
  } catch {
    process.stderr.write(`repo-secret-scan: failed to list tracked files (git ls-files -z) in ${root}\n`)
    process.exit(2)
  }

  if (trackedFiles.length === 0) {
    process.stderr.write(`repo-secret-scan: no tracked files found in ${root}\n`)
    process.exit(2)
  }

  const result = scanRepoTrackedFiles({ root, trackedFiles })

  if (result.staleAllowlist.length > 0) {
    process.stdout.write('repo-secret-scan: stale allowlist entries (safe to remove):\n')
    for (const entry of result.staleAllowlist) {
      process.stdout.write(`  [${entry.rule}] ${entry.file}\n`)
    }
  }

  if (result.unreadable.length > 0) {
    process.stderr.write(`repo-secret-scan: ${result.unreadable.length} tracked file(s) unreadable:\n`)
    for (const file of result.unreadable) {
      process.stderr.write(`  ${file}\n`)
    }
  }

  if (result.violations.length > 0) {
    process.stderr.write(`repo-secret-scan: ${result.violations.length} forbidden tracked file(s) found:\n`)
    for (const violation of result.violations) {
      process.stderr.write(`  [${violation.rule}] ${violation.file}\n`)
    }
    process.stderr.write('Remove the file from git tracking and rotate the credential if it is real.\n')
    process.exit(1)
  }

  if (result.unreadable.length > 0) {
    process.stderr.write('Restore the tracked file(s) or run from a full checkout so content rules can run.\n')
    process.exit(2)
  }

  process.stdout.write(`repo-secret-scan: ok (${result.scannedFiles} tracked files scanned)\n`)
}

const isDirectRun = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (isDirectRun) {
  main()
}
