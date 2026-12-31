import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type HulaEnv, validateEnv } from '~/build/validateEnv'

const repoRoot = resolve(__dirname, '..', '..')

const ALL_ENVS: HulaEnv[] = ['dev-local', 'dev-shared', 'qa', 'staging', 'preprod', 'prod']
const NON_LOCAL_ENVS: HulaEnv[] = ['dev-shared', 'qa', 'staging', 'preprod', 'prod']

function completeBag(env: HulaEnv): Record<string, string> {
  return {
    VITE_HULA_ENV: env,
    VITE_APP_NAME: 'TJG',
    VITE_HOMESERVER_URL: env === 'dev-local' ? 'http://localhost:8008' : 'https://matrix.example.com',
    VITE_MATRIX_SDK_MODE: 'next',
    VITE_MATRIX_SDK_COMMIT: '0123456789abcdef0123456789abcdef01234567',
    VITE_TELEMETRY_DSN: 'https://telemetry.example.com',
    VITE_CLIENT_PROOF_MODE: 'enforce'
  }
}

function errorsFor(result: ReturnType<typeof validateEnv>, key: string): string[] {
  return result.issues.filter((issue) => issue.key === key && issue.severity === 'error').map((issue) => issue.message)
}

describe('validateEnv env tiers hardening', () => {
  it.each(ALL_ENVS)('accepts a complete %s bag', (env) => {
    const result = validateEnv(completeBag(env))

    expect(result.resolvedEnv).toBe(env)
    expect(result.ok).toBe(true)
    expect(errorsFor(result, 'VITE_HULA_ENV')).toEqual([])
  })

  it.each(NON_LOCAL_ENVS)('rejects http://localhost homeserver in %s', (env) => {
    const result = validateEnv({ ...completeBag(env), VITE_HOMESERVER_URL: 'http://localhost:8008' })

    expect(result.ok).toBe(false)
    expect(errorsFor(result, 'VITE_HOMESERVER_URL').length).toBeGreaterThan(0)
  })

  it('rejects plain http homeserver in staging', () => {
    const result = validateEnv({ ...completeBag('staging'), VITE_HOMESERVER_URL: 'http://matrix.example.com' })

    expect(result.ok).toBe(false)
    expect(errorsFor(result, 'VITE_HOMESERVER_URL').length).toBeGreaterThan(0)
  })

  it('rejects non-https homeserver in prod', () => {
    for (const homeserver of ['http://matrix.example.com', 'http://localhost:8008']) {
      const result = validateEnv({ ...completeBag('prod'), VITE_HOMESERVER_URL: homeserver })

      expect(result.ok).toBe(false)
      expect(errorsFor(result, 'VITE_HOMESERVER_URL').length).toBeGreaterThan(0)
    }
  })

  it('requires VITE_CLIENT_PROOF_MODE=enforce in prod', () => {
    for (const proofMode of ['off', 'audit', undefined]) {
      const bag = completeBag('prod')
      if (proofMode === undefined) {
        delete bag.VITE_CLIENT_PROOF_MODE
      } else {
        bag.VITE_CLIENT_PROOF_MODE = proofMode
      }

      const result = validateEnv(bag)

      expect(result.ok).toBe(false)
      expect(errorsFor(result, 'VITE_CLIENT_PROOF_MODE').length).toBeGreaterThan(0)
    }
  })

  it.each(ALL_ENVS)('requires VITE_CLIENT_PROOF_MODE=enforce for backend-connected %s builds', (env) => {
    for (const proofMode of ['off', 'audit', undefined]) {
      const bag = completeBag(env)
      if (proofMode === undefined) {
        delete bag.VITE_CLIENT_PROOF_MODE
      } else {
        bag.VITE_CLIENT_PROOF_MODE = proofMode
      }

      const result = validateEnv(bag)

      expect(result.ok).toBe(false)
      expect(errorsFor(result, 'VITE_CLIENT_PROOF_MODE').length).toBeGreaterThan(0)
    }
  })

  it('allows proof off only in explicit dev-local pure UI mock mode', () => {
    const result = validateEnv({
      ...completeBag('dev-local'),
      VITE_UI_MOCK: '1',
      VITE_HOMESERVER_URL: 'http://127.0.0.1:9',
      VITE_CLIENT_PROOF_MODE: 'off'
    })

    expect(result.ok).toBe(true)
  })

  it('rejects pure UI mock in production builds and with non-local backend/proxy', () => {
    const production = validateEnv(
      {
        ...completeBag('dev-local'),
        VITE_UI_MOCK: '1',
        VITE_HOMESERVER_URL: 'http://127.0.0.1:9',
        VITE_CLIENT_PROOF_MODE: 'off'
      },
      { productionBuild: true }
    )
    expect(production.ok).toBe(false)
    expect(errorsFor(production, 'VITE_UI_MOCK').length).toBeGreaterThan(0)

    const remote = validateEnv({
      ...completeBag('dev-local'),
      VITE_UI_MOCK: '1',
      VITE_HOMESERVER_URL: 'https://matrix.example.com',
      VITE_CLIENT_PROOF_MODE: 'off'
    })
    expect(remote.ok).toBe(false)
    expect(errorsFor(remote, 'VITE_HOMESERVER_URL').length).toBeGreaterThan(0)

    const proxied = validateEnv({
      ...completeBag('dev-local'),
      VITE_UI_MOCK: '1',
      VITE_HOMESERVER_URL: 'http://127.0.0.1:9',
      VITE_PROXY_TARGET: 'https://matrix.example.com',
      VITE_CLIENT_PROOF_MODE: 'off'
    })
    expect(proxied.ok).toBe(false)
    expect(errorsFor(proxied, 'VITE_PROXY_TARGET').length).toBeGreaterThan(0)
  })

  it('still rejects non-next SDK mode in prod', () => {
    const result = validateEnv({ ...completeBag('prod'), VITE_MATRIX_SDK_MODE: 'hybrid' })

    expect(result.ok).toBe(false)
    expect(errorsFor(result, 'VITE_MATRIX_SDK_MODE').length).toBeGreaterThan(0)
  })

  it('treats staging as a strict env that requires VITE_MATRIX_SDK_COMMIT', () => {
    const bag = completeBag('staging')
    delete bag.VITE_MATRIX_SDK_COMMIT

    const result = validateEnv(bag)

    expect(result.ok).toBe(false)
    expect(errorsFor(result, 'VITE_MATRIX_SDK_COMMIT')[0]).toContain('VITE_HULA_ENV=staging')
  })

  it('keeps unknown VITE_HULA_ENV rejected', () => {
    const result = validateEnv({ ...completeBag('dev-local'), VITE_HULA_ENV: 'sandbox' })

    expect(result.ok).toBe(false)
    expect(errorsFor(result, 'VITE_HULA_ENV').length).toBeGreaterThan(0)
  })

  it('fails closed to prod when VITE_HULA_ENV is missing in a production build', () => {
    const bag = completeBag('prod')
    delete bag.VITE_HULA_ENV
    bag.VITE_CLIENT_PROOF_MODE = 'audit'

    const result = validateEnv(bag, { productionBuild: true })

    expect(result.resolvedEnv).toBe('prod')
    expect(result.ok).toBe(false)
    expect(errorsFor(result, 'VITE_CLIENT_PROOF_MODE').length).toBeGreaterThan(0)
  })

  it('keeps dev-local fallback when VITE_HULA_ENV is missing outside production builds', () => {
    const bag = completeBag('dev-local')
    delete bag.VITE_HULA_ENV

    const result = validateEnv(bag)

    expect(result.resolvedEnv).toBe('dev-local')
    expect(result.ok).toBe(true)
  })

  it('validates VITE_CAPABILITY_TTL_MS as an integer within [1000, 86400000]', () => {
    expect(validateEnv({ ...completeBag('dev-local'), VITE_CAPABILITY_TTL_MS: '300000' }).ok).toBe(true)
    expect(validateEnv({ ...completeBag('dev-local'), VITE_CAPABILITY_TTL_MS: '1000' }).ok).toBe(true)
    expect(validateEnv({ ...completeBag('dev-local'), VITE_CAPABILITY_TTL_MS: '86400000' }).ok).toBe(true)

    for (const invalid of ['0', '999', '86400001', '1.5', 'abc']) {
      const result = validateEnv({ ...completeBag('dev-local'), VITE_CAPABILITY_TTL_MS: invalid })

      expect(result.ok).toBe(false)
      expect(errorsFor(result, 'VITE_CAPABILITY_TTL_MS').length).toBeGreaterThan(0)
    }
  })

  it('documents the staging tier and prod enforce example in .env.example', () => {
    const content = readFileSync(resolve(repoRoot, '.env.example'), 'utf8')

    expect(content).toMatch(/VITE_HULA_ENV/)
    expect(content).toContain('staging')
    expect(content).toMatch(/VITE_CLIENT_PROOF_MODE=enforce/)
  })
})
