import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ALLOWLIST, listTrackedFiles, scanRepoTrackedFiles } from '../../scripts/check-repo-secrets.mjs'

/**
 * check-repo-secrets 守护单测（Task 7）。
 *
 * 判据：`git ls-files` 跟踪文件中不得出现 PEM 私钥头、JWK 私钥字段 `"d"`、
 * 证书/keystore 扩展、`keystore.properties`、非 example 的 `.env*`。
 * 命中时只列出文件路径与规则名，绝不输出文件内容。
 */

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-repo-secrets.mjs')
const ALLOWED_FIXTURE = 'src/services/matrix/network/__tests__/fixtures/tjg-client-proof-v1-vectors.json'

const tempDirs: string[] = []

function createFixtureRepo(files: Record<string, string | Buffer>): { root: string; trackedFiles: string[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tjg-repo-secrets-'))
  tempDirs.push(root)
  const trackedFiles = Object.keys(files)
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return { root, trackedFiles }
}

function scanFixtures(files: Record<string, string | Buffer>) {
  const { root, trackedFiles } = createFixtureRepo(files)
  return scanRepoTrackedFiles({ root, trackedFiles })
}

function initGitFixture(root: string): void {
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['add', '-A'], { cwd: root })
}

// 拼接构造，避免本测试文件自身被仓库扫描命中。
const PEM_RSA_HEADER = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('')
const PEM_EC_HEADER = ['-----BEGIN ', 'EC PRIVATE KEY-----'].join('')
const PRIVATE_JWK = JSON.stringify({
  kty: 'EC',
  crv: 'P-256',
  x: 'x'.repeat(43),
  y: 'y'.repeat(43),
  d: 'd'.repeat(43)
})
const PRIVATE_RSA_JWK = JSON.stringify({
  kty: 'RSA',
  n: 'n'.repeat(342),
  e: 'AQAB',
  d: 'd'.repeat(342),
  p: 'p'.repeat(171),
  q: 'q'.repeat(171)
})
const PUBLIC_RSA_JWK = JSON.stringify({ kty: 'RSA', n: 'n'.repeat(342), e: 'AQAB' })

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('check-repo-secrets 命中判据', () => {
  it('PEM 私钥头（RSA/EC）命中即失败', () => {
    const result = scanFixtures({
      'docs/notes.txt': `leaked:\n${PEM_RSA_HEADER}\n`,
      'config/key.pem.txt': PEM_EC_HEADER
    })

    expect(result.violations.map((v) => `${v.file}:${v.rule}`).sort()).toEqual([
      'config/key.pem.txt:private-key-header',
      'docs/notes.txt:private-key-header'
    ])
  })

  it('JWK 私钥字段 "d" 命中即失败', () => {
    const result = scanFixtures({
      'fixtures/keys.json': PRIVATE_JWK,
      'src/clientProof.ts': `export const key = ${PRIVATE_JWK}`
    })

    expect(result.violations.map((v) => `${v.file}:${v.rule}`).sort()).toEqual([
      'fixtures/keys.json:jwk-private-key',
      'src/clientProof.ts:jwk-private-key'
    ])
  })

  it('RSA JWK 私钥字段命中、公钥不命中', () => {
    const result = scanFixtures({
      'fixtures/rsa-private.json': PRIVATE_RSA_JWK,
      'fixtures/rsa-public.json': PUBLIC_RSA_JWK
    })

    expect(result.violations.map((v) => `${v.file}:${v.rule}`)).toEqual(['fixtures/rsa-private.json:jwk-private-key'])
  })

  it('证书/keystore 扩展与 keystore.properties 命中即失败', () => {
    const result = scanFixtures({
      'certs/distribution.p12': 'not-really-binary',
      'certs/AuthKey.p8': 'not-really-binary',
      'certs/windows.pfx': 'not-really-binary',
      'android/upload.jks': 'not-really-binary',
      'android/release.keystore': 'not-really-binary',
      'profiles/app.mobileprovision': 'not-really-binary',
      'src-tauri/gen/android/keystore.properties': 'storeFile=/tmp/upload.jks\n'
    })

    expect(result.violations.map((v) => `${v.file}:${v.rule}`).sort()).toEqual([
      'android/release.keystore:certificate-or-keystore-file',
      'android/upload.jks:certificate-or-keystore-file',
      'certs/AuthKey.p8:certificate-or-keystore-file',
      'certs/distribution.p12:certificate-or-keystore-file',
      'certs/windows.pfx:certificate-or-keystore-file',
      'profiles/app.mobileprovision:certificate-or-keystore-file',
      'src-tauri/gen/android/keystore.properties:keystore-properties'
    ])
  })

  it('非 example 的 .env* 命中即失败', () => {
    const result = scanFixtures({
      '.env': 'VITE_HOMESERVER_URL=http://localhost:8008\n',
      '.env.local': 'VITE_HOMESERVER_URL=http://localhost:8008\n',
      '.env.development': 'VITE_HOMESERVER_URL=http://localhost:8008\n',
      '.env.staging': 'VITE_HOMESERVER_URL=https://staging.example\n',
      '.env.qa': 'VITE_HOMESERVER_URL=https://qa.example\n',
      '.env.preprod': 'VITE_HOMESERVER_URL=https://preprod.example\n',
      'apps/web/.env.custom': 'VITE_HOMESERVER_URL=https://custom.example\n'
    })

    expect(result.violations.map((v) => `${v.file}:${v.rule}`).sort()).toEqual([
      '.env.development:env-file',
      '.env.local:env-file',
      '.env.preprod:env-file',
      '.env.qa:env-file',
      '.env.staging:env-file',
      '.env:env-file',
      'apps/web/.env.custom:env-file'
    ])
  })
})

describe('check-repo-secrets 安全放行', () => {
  it('example 环境文件、公钥 JWK、普通文档与源码均通过', () => {
    const publicJwk = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) })
    const result = scanFixtures({
      '.env.example': 'VITE_HOMESERVER_URL=http://localhost:8008\n',
      '.env.macos-signing.example': 'APPLE_ID=\n',
      'docs/security.md': 'Never commit private keys or PEM blocks to the repository.\n',
      'fixtures/public-key.json': publicJwk,
      'fixtures/unrelated-d.json': JSON.stringify({ d: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
      'src/keystore.ts': 'export const note = "keystore.properties is generated at release time"\n',
      'certs/readme.txt': 'The .p12 file is generated by CI at release time.\n'
    })

    expect(result.violations).toEqual([])
  })

  it('JWK 私钥 allowlist 仅豁免登记的测试向量文件', () => {
    expect(ALLOWLIST).toContainEqual(expect.objectContaining({ file: ALLOWED_FIXTURE, rule: 'jwk-private-key' }))

    const result = scanFixtures({
      [ALLOWED_FIXTURE]: PRIVATE_JWK,
      'fixtures/other-private-key.json': PRIVATE_JWK
    })

    expect(result.violations.map((v) => v.file)).toEqual(['fixtures/other-private-key.json'])
  })

  it('allowlist 只豁免指定规则，登记文件里的 PEM 私钥头仍然失败', () => {
    const result = scanFixtures({
      [ALLOWED_FIXTURE]: `${PEM_RSA_HEADER}\n${PRIVATE_JWK}`
    })

    expect(result.violations.map((v) => `${v.file}:${v.rule}`)).toEqual([`${ALLOWED_FIXTURE}:private-key-header`])
  })
})

describe('check-repo-secrets CLI', () => {
  it('命中时非 0 退出、只列文件路径且不泄露内容', () => {
    const secretValue = 'TOP_SECRET_VALUE_DO_NOT_PRINT_123'
    const secretCertBody = 'BINARY_CERT_BODY_DO_NOT_PRINT_456'
    const { root } = createFixtureRepo({
      'config/.env.staging': `${secretValue}\n`,
      'certs/signing.p12': secretCertBody
    })
    initGitFixture(root)

    const proc = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' })
    const output = `${proc.stdout}${proc.stderr}`

    expect(proc.status).toBe(1)
    expect(output).toContain('config/.env.staging')
    expect(output).toContain('certs/signing.p12')
    expect(output).not.toContain(secretValue)
    expect(output).not.toContain(secretCertBody)
  })

  it('安全仓库退出 0', () => {
    const { root } = createFixtureRepo({
      '.env.example': 'VITE_HOMESERVER_URL=http://localhost:8008\n',
      'src/index.ts': 'export const ok = true\n'
    })
    initGitFixture(root)

    const proc = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' })

    expect(proc.status).toBe(0)
    expect(`${proc.stdout}${proc.stderr}`).toContain('repo-secret-scan: ok')
  })
})

describe('check-repo-secrets fail-closed', () => {
  it('git 跟踪但工作区不可读的文件计入 unreadable', () => {
    const { root, trackedFiles } = createFixtureRepo({ 'src/ok.ts': 'export const ok = true\n' })
    const result = scanRepoTrackedFiles({ root, trackedFiles: [...trackedFiles, 'src/missing.ts'] })

    expect(result.unreadable).toEqual(['src/missing.ts'])
  })

  it('跟踪文件工作区不可读时退出 2', () => {
    const { root } = createFixtureRepo({ 'src/index.ts': 'export const ok = true\n' })
    initGitFixture(root)
    fs.rmSync(path.join(root, 'src/index.ts'))

    const proc = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' })
    const output = `${proc.stdout}${proc.stderr}`

    expect(proc.status).toBe(2)
    expect(output).toContain('src/index.ts')
  })
})

describe('check-repo-secrets 仓库自洽', () => {
  it('当前仓库跟踪文件无泄露命中，且 allowlist 账实相符', () => {
    const trackedFiles = listTrackedFiles(REPO_ROOT)
    const result = scanRepoTrackedFiles({ root: REPO_ROOT, trackedFiles })

    expect(trackedFiles.length).toBeGreaterThan(1000)
    expect(result.violations, JSON.stringify(result.violations, null, 2)).toEqual([])
    expect(result.staleAllowlist, JSON.stringify(result.staleAllowlist, null, 2)).toEqual([])
  })
})
