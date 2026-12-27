import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatScanResult, scanBuildOutput, validatePublicEnvKeys } from '~/build/buildSecretScan'
import { validateEnv } from '~/build/validateEnv'

const tempDirs: string[] = []

function createDist(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tjg-build-secret-scan-'))
  tempDirs.push(dir)
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, relative)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('buildSecretScan', () => {
  it('flags backend secret patterns and hard-coded password literals in build output', () => {
    const privateKeyHeader = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
    const fakePassword = ['Sup3r', 'Secret', '90'].join('')
    const dir = createDist({
      'assets/app.js': [
        `const key = '${privateKeyHeader}'`,
        `const cfg = { shared_secret: 'x' }`,
        `const smtp = { smtp_password: 'x' }`,
        `const reg = '/_synapse/admin/v1/admin_registration'`,
        `const password = '${fakePassword}'`
      ].join('\n'),
      'assets/logo.png': `binary-${privateKeyHeader}`
    })

    const result = scanBuildOutput(dir)

    expect(result.missing).toBe(false)
    expect(result.scannedFiles).toBe(1)
    expect(result.findings.map((f) => f.rule)).toEqual([
      'private-key-header',
      'shared-secret',
      'admin-registration',
      'smtp-password',
      'password-literal'
    ])
    expect(result.findings.every((f) => f.file === 'assets/app.js' && f.line > 0)).toBe(true)
    expect(formatScanResult(result, dir)).toContain('5 finding(s)')
  })

  it('flags EC private key headers and JWK private key fields separately', () => {
    const ecHeader = ['-----BEGIN ', 'EC PRIVATE KEY-----'].join('')
    const privateJwk = JSON.stringify({
      kty: 'EC',
      crv: 'P-256',
      x: 'x'.repeat(43),
      y: 'y'.repeat(43),
      d: 'd'.repeat(43)
    })
    const publicJwk = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) })
    const dir = createDist({
      'assets/app.js': [
        `const ec = '${ecHeader}'`,
        `const privateJwk = ${privateJwk}`,
        `const publicJwk = ${publicJwk}`
      ].join('\n')
    })

    const result = scanBuildOutput(dir)

    expect(result.missing).toBe(false)
    expect(result.findings.map((f) => f.rule)).toEqual(['ec-private-key', 'jwk-private-key'])
    expect(result.findings.map((f) => f.line)).toEqual([1, 2])
  })

  it('flags RSA private JWK fields and ignores public RSA JWKs', () => {
    const privateJwk = JSON.stringify({
      kty: 'RSA',
      n: 'n'.repeat(342),
      e: 'AQAB',
      d: 'd'.repeat(342),
      p: 'p'.repeat(171),
      q: 'q'.repeat(171)
    })
    const publicJwk = JSON.stringify({ kty: 'RSA', n: 'n'.repeat(342), e: 'AQAB' })
    const dir = createDist({
      'assets/app.js': [`const priv = ${privateJwk}`, `const pub = ${publicJwk}`].join('\n')
    })

    const result = scanBuildOutput(dir)

    expect(result.findings.map((f) => f.rule)).toEqual(['jwk-private-key'])
    expect(result.findings.map((f) => f.line)).toEqual([1])
  })

  it('ignores benign password labels, route paths and identifiers', () => {
    const dir = createDist({
      'assets/app.js': [
        'const label = { password: "Password" }',
        'const zh = { password: "请输入密码" }',
        'const route = { new_password: "/account/password/email/submitToken" }',
        'const key = { password: "submitTokenField" }'
      ].join('\n')
    })

    const result = scanBuildOutput(dir)

    expect(result.missing).toBe(false)
    expect(result.findings).toEqual([])
    expect(formatScanResult(result, dir)).toContain('ok (1 files scanned')
  })

  it('reports missing dist directories', () => {
    const missingDir = path.join(os.tmpdir(), `tjg-missing-dist-${Date.now()}`)
    const result = scanBuildOutput(missingDir)

    expect(result).toMatchObject({ findings: [], scannedFiles: 0, missing: true })
    expect(formatScanResult(result, missingDir)).toContain('dist directory not found')
  })

  it('rejects secret-looking public env keys while allowing public config', () => {
    const issues = validatePublicEnvKeys({
      VITE_ADMIN_REGISTRATION_SECRET: 'x',
      VITE_SMTP_PASSWORD: 'x',
      VITE_FOO_PEPPER: 'x',
      VITE_BAR_PRIVATE_KEY: 'x',
      VITE_HOMESERVER_URL: 'https://example.org',
      VITE_CLIENT_PROOF_MODE: 'enforce'
    })

    expect(issues.map((issue) => issue.key)).toEqual([
      'VITE_ADMIN_REGISTRATION_SECRET',
      'VITE_SMTP_PASSWORD',
      'VITE_FOO_PEPPER',
      'VITE_BAR_PRIVATE_KEY'
    ])
  })

  it('surfaces forbidden public env keys through validateEnv', () => {
    const result = validateEnv({
      VITE_HOMESERVER_URL: 'http://localhost:8008',
      VITE_APP_NAME: 'TJG',
      VITE_SMTP_PASSWORD: 'x'
    })

    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.key === 'VITE_SMTP_PASSWORD' && issue.severity === 'error')).toBe(true)
  })
})
