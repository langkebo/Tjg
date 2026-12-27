#!/usr/bin/env node
/**
 * check-build-secrets — block backend secrets from frontend build output.
 *
 * Usage:
 *   node scripts/check-build-secrets.mjs [--dist dist]
 *
 * Fails when:
 * - a `VITE_*SECRET* / VITE_*PASSWORD* / VITE_*PEPPER* / VITE_*PRIVATE_KEY*`
 *   (or SMTP / HMAC / CREDENTIAL / ADMIN_KEY) variable is present in the
 *   environment or dotenv files, or
 * - the build output contains PEM / EC private key headers, JWK private key
 *   fields, backend secret field names or high-confidence hard-coded password
 *   literals.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  formatScanResult,
  scanBuildOutput,
  validatePublicEnvKeys,
} from '../build/buildSecretScan.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseDotenv(body) {
  const out = {}
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1)
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

function loadEnvKeys() {
  const merged = {}
  for (const name of fs.readdirSync(repoRoot)) {
    if (/^\.env(?:\..+)?$/.test(name)) {
      const full = path.join(repoRoot, name)
      if (!fs.statSync(full).isFile()) continue
      Object.assign(merged, parseDotenv(fs.readFileSync(full, 'utf8')))
    }
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('VITE_')) merged[key] = process.env[key]
  }
  return merged
}

function parseArgs(argv) {
  const distFlag = argv.indexOf('--dist')
  return {
    dist: path.resolve(
      repoRoot,
      distFlag >= 0 ? (argv[distFlag + 1] ?? 'dist') : (argv.find((a) => !a.startsWith('--')) ?? 'dist'),
    ),
  }
}

function main() {
  const { dist } = parseArgs(process.argv.slice(2))
  const envIssues = validatePublicEnvKeys(loadEnvKeys())
  if (envIssues.length > 0) {
    process.stderr.write(
      `build-secret-scan: ${envIssues.length} forbidden public env key(s)\n${envIssues
        .map((issue) => `  [${issue.key}] ${issue.message}`)
        .join('\n')}\n`,
    )
    process.exit(1)
  }

  const result = scanBuildOutput(dist)
  const formatted = formatScanResult(result, dist)
  if (result.missing || result.findings.length > 0) {
    process.stderr.write(`${formatted}\n`)
    process.exit(1)
  }
  process.stdout.write(`${formatted}\n`)
}

main()
