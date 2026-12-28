import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  inspectInstalled,
  provisionClientMtls,
  resolveAppDataDir,
  resolveTargetDir,
  validateClientIdentity
} from '../../scripts/provision-client-mtls.mjs'

/**
 * provision-client-mtls 守护单测：证书匹配/有效期校验、安装/轮换/状态检查、平台目录推导。
 */

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tjg-provision-mtls-'))
  tempDirs.push(dir)
  return dir
}

function generateSelfSigned(dir: string, name: string, days = 2): { certPath: string; keyPath: string } {
  const certPath = path.join(dir, `${name}.pem`)
  const keyPath = path.join(dir, `${name}.key`)
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      String(days),
      '-subj',
      `/CN=${name}`
    ],
    { stdio: 'ignore' }
  )
  return { certPath, keyPath }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('provision-client-mtls', () => {
  it('resolves platform app data directories', () => {
    expect(resolveAppDataDir({ platform: 'darwin', env: {}, homedir: '/Users/tester' })).toBe(
      '/Users/tester/Library/Application Support/com.tjg.pc'
    )
    expect(resolveAppDataDir({ platform: 'linux', env: { XDG_DATA_HOME: '/data' }, homedir: '/home/tester' })).toBe(
      '/data/com.tjg.pc'
    )
    expect(
      resolveAppDataDir({
        platform: 'win32',
        env: { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' },
        homedir: 'C:\\Users\\tester'
      })
    ).toBe(path.join('C:\\Users\\tester\\AppData\\Roaming', 'com.tjg.pc'))
    expect(resolveTargetDir({ dataDir: '/custom/data' })).toBe('/custom/data/client-mtls')
  })

  it('installs certificate pair atomically with 0600 private key', () => {
    const work = makeTempDir()
    const { certPath, keyPath } = generateSelfSigned(work, 'client-a')
    const targetDir = path.join(work, 'app-data', 'client-mtls')

    const result = provisionClientMtls({ certPath, keyPath, targetDir })
    expect(result.previous).toMatchObject({ installed: false })
    expect(result.subject).toContain('client-a')

    const installed = inspectInstalled(targetDir)
    expect(installed).toMatchObject({ installed: true })
    expect(installed.subject).toContain('client-a')
    expect(installed.keyMode).toBe(0o600)
    expect(fs.readFileSync(path.join(targetDir, 'client-tjg.pem'))).toEqual(fs.readFileSync(certPath))
    expect(fs.readFileSync(path.join(targetDir, 'client-tjg.key'))).toEqual(fs.readFileSync(keyPath))
    // 不残留临时文件
    expect(fs.readdirSync(targetDir).sort()).toEqual(['client-tjg.key', 'client-tjg.pem'])
  })

  it('rotates an existing installation and keeps previous snapshot', () => {
    const work = makeTempDir()
    const first = generateSelfSigned(work, 'client-old')
    const second = generateSelfSigned(work, 'client-new')
    const targetDir = path.join(work, 'client-mtls')

    const initial = provisionClientMtls({ certPath: first.certPath, keyPath: first.keyPath, targetDir })
    const rotated = provisionClientMtls({ certPath: second.certPath, keyPath: second.keyPath, targetDir })
    expect(rotated.previous).toMatchObject({ installed: true })
    expect(rotated.previous.subject).toContain('client-old')
    expect(rotated.previous.serialNumber).not.toBe(rotated.serialNumber)
    expect(inspectInstalled(targetDir).subject).toContain('client-new')
    expect(initial.serialNumber).not.toBe(rotated.serialNumber)
  })

  it('rejects mismatched key without touching the installed pair', () => {
    const work = makeTempDir()
    const oldPair = generateSelfSigned(work, 'client-old')
    const newCert = generateSelfSigned(work, 'client-new-cert')
    const otherKey = generateSelfSigned(work, 'client-other-key')
    const targetDir = path.join(work, 'client-mtls')
    provisionClientMtls({ certPath: oldPair.certPath, keyPath: oldPair.keyPath, targetDir })
    const before = fs.readFileSync(path.join(targetDir, 'client-tjg.pem'))

    expect(() => provisionClientMtls({ certPath: newCert.certPath, keyPath: otherKey.keyPath, targetDir })).toThrow(
      /does not match private key/
    )
    expect(fs.readFileSync(path.join(targetDir, 'client-tjg.pem'))).toEqual(before)
  })

  it('rejects expired certificates and breakage is visible in status', () => {
    const work = makeTempDir()
    const { certPath, keyPath } = generateSelfSigned(work, 'client-expired')
    const certPem = fs.readFileSync(certPath, 'utf8')
    const keyPem = fs.readFileSync(keyPath, 'utf8')
    expect(() => validateClientIdentity(certPem, keyPem, new Date('2099-01-01T00:00:00Z'))).toThrow(/expired/)

    const targetDir = path.join(work, 'client-mtls')
    fs.mkdirSync(targetDir, { recursive: true })
    fs.writeFileSync(path.join(targetDir, 'client-tjg.pem'), certPem)
    fs.writeFileSync(path.join(targetDir, 'client-tjg.key'), keyPem)
    const broken = inspectInstalled(targetDir, new Date('2099-01-01T00:00:00Z'))
    expect(broken.broken).toMatch(/expired/)
  })

  it('dry-run validates without writing files', () => {
    const work = makeTempDir()
    const { certPath, keyPath } = generateSelfSigned(work, 'client-dry')
    const targetDir = path.join(work, 'client-mtls')
    const result = provisionClientMtls({ certPath, keyPath, targetDir, dryRun: true })
    expect(result.dryRun).toBe(true)
    expect(fs.existsSync(targetDir)).toBe(false)
  })
})
