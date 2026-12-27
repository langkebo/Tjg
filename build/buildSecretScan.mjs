/**
 * Frontend build-output secret scanner.
 *
 * Canonical dependency-free implementation shared by:
 * - Vite build plugin (`build/buildSecretScan.ts` -> `vite.config.ts`)
 * - standalone CLI (`scripts/check-build-secrets.mjs`)
 *
 * Only reports rule ids / file names / line numbers: never echoes the matched
 * text, so CI logs cannot leak a real secret that slipped into a bundle.
 */

import fs from 'node:fs'
import path from 'node:path'
import { validatePublicEnvKeys } from './publicEnvPolicy.mjs'

export { validatePublicEnvKeys }

/** @typedef {{ rule: string, file: string, line: number }} SecretFinding */

const PASSWORD_LITERAL =
  /\b(?:password|passwd|new_password|admin_password|smtp_password)\b\s*[:=]\s*["'`]([^"'`]{8,128})["'`]/gi

const JWK_PRIVATE_FIELD = /"d"\s*:\s*"[A-Za-z0-9_-]{20,}"/g
const JWK_METADATA = /"kty"\s*:/
// EC/OKP public coordinates (`crv`/`x`/`y`) or RSA parameters (`n`/`p`/`q`) must
// accompany `d`, otherwise an unrelated `"d"` field would false-positive.
const JWK_PUBLIC_PARAMETER = /"(?:crv|x|y|n|p|q)"\s*:/

/**
 * Broad PEM private key header, including EC. Shared with the repository guard;
 * the build scanner splits EC into its own rule id for more specific reporting.
 */
export const PEM_PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/

// Constructed from pieces so this scanner's own source never contains a literal
// PEM header that the repository secret guard would flag.
const EC_PRIVATE_KEY_PATTERN = new RegExp(['-----BEGIN ', 'EC PRIVATE KEY-----'].join(''))

/**
 * Heuristic for a hard-coded credential literal: printable ASCII without
 * spaces, containing both letters and digits, and not a path/key identifier.
 *
 * @param {string} value
 */
function looksLikeLiteralSecret(value) {
  if (!/^[\x21-\x7e]+$/.test(value)) return false
  if (/^[/.#@]/.test(value)) return false
  if (/^https?:\/\//i.test(value)) return false
  if (!/[0-9]/.test(value) || !/[A-Za-z]/.test(value)) return false
  if (/^[a-z]+(?:[A-Z][a-z]+)+$/.test(value)) return false
  return true
}

/**
 * @param {string} text
 * @param {number} index
 * @returns {number} 1-based line number of `index`
 */
function lineAt(text, index) {
  if (index < 0) return 0
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

/**
 * @param {string} text
 * @returns {number} 1-based line number of first match in `text`
 */
function findLine(text, pattern) {
  return lineAt(text, text.search(pattern))
}

/**
 * @param {string} text
 * @returns {number} 1-based line number of the first secret-like password literal
 */
function findPasswordLiteralLine(text) {
  PASSWORD_LITERAL.lastIndex = 0
  let match
  while ((match = PASSWORD_LITERAL.exec(text)) !== null) {
    if (looksLikeLiteralSecret(match[1])) return lineAt(text, match.index)
  }
  return 0
}

/**
 * @param {string} text
 * @returns {number} 1-based line number of the first JWK private key field
 */
export function findJwkPrivateKeyLine(text) {
  JWK_PRIVATE_FIELD.lastIndex = 0
  let match
  while ((match = JWK_PRIVATE_FIELD.exec(text)) !== null) {
    const start = Math.max(0, match.index - 500)
    const end = Math.min(text.length, match.index + match[0].length + 500)
    const context = text.slice(start, end)
    if (JWK_METADATA.test(context) && JWK_PUBLIC_PARAMETER.test(context)) return lineAt(text, match.index)
  }
  return 0
}

export const SECRET_RULES = [
  {
    id: 'private-key-header',
    pattern: /-----BEGIN (?!EC PRIVATE KEY-----)[A-Z0-9 ]*PRIVATE KEY-----/
  },
  { id: 'ec-private-key', pattern: EC_PRIVATE_KEY_PATTERN },
  { id: 'jwk-private-key', find: findJwkPrivateKeyLine },
  { id: 'token-hash-secret', pattern: /\bTOKEN_HASH_SECRET\b/ },
  { id: 'shared-secret', pattern: /\bshared_secret\b/ },
  { id: 'auth-secrets', pattern: /\bauth_secrets\b/ },
  { id: 'admin-mfa-shared-secret', pattern: /\badmin_mfa_shared_secret\b/ },
  { id: 'admin-registration', pattern: /\badmin_registration\b/ },
  { id: 'password-pepper', pattern: /\bpassword_pepper\b/ },
  { id: 'email-token-hmac', pattern: /\bemail_token_hmac\b/ },
  { id: 'smtp-password', pattern: /\bsmtp_password\b/ },
  { id: 'signing-key-master-key', pattern: /\bsigning_key_master_key\b/ },
  { id: 'password-literal', find: findPasswordLiteralLine },
]

/** @param {string} file */
function isScannableFile(file) {
  return /\.(?:[cm]?js|ts|tsx|jsx|html?|css|json|map|svg|txt|webmanifest)$/i.test(file)
}

/**
 * Recursively scan a build output directory for backend-secret patterns.
 *
 * @param {string} distDir
 * @returns {{ findings: SecretFinding[], scannedFiles: number, missing: boolean }}
 */
export function scanBuildOutput(distDir) {
  if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
    return { findings: [], scannedFiles: 0, missing: true }
  }
  /** @type {SecretFinding[]} */
  const findings = []
  let scannedFiles = 0

  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(full)
        continue
      }
      if (!entry.isFile() || !isScannableFile(entry.name)) continue
      let text
      try {
        text = fs.readFileSync(full, 'utf8')
      } catch {
        continue
      }
      scannedFiles += 1
      const relative = path.relative(distDir, full)
      for (const rule of SECRET_RULES) {
        const line = rule.find ? rule.find(text) : findLine(text, rule.pattern)
        if (line > 0) {
          findings.push({ rule: rule.id, file: relative, line })
        }
      }
    }
  }

  walk(distDir)
  return { findings, scannedFiles, missing: false }
}

/**
 * @param {{ findings: SecretFinding[], scannedFiles: number, missing: boolean }} result
 * @param {string} distDir
 */
export function formatScanResult(result, distDir) {
  if (result.missing) {
    return `build-secret-scan: dist directory not found: ${distDir}`
  }
  if (result.findings.length === 0) {
    return `build-secret-scan: ok (${result.scannedFiles} files scanned in ${distDir})`
  }
  const lines = result.findings.map((f) => `  [${f.rule}] ${f.file}:${f.line}`)
  return `build-secret-scan: ${result.findings.length} finding(s) in ${distDir}\n${lines.join('\n')}`
}
