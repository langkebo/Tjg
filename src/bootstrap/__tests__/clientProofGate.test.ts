import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enforceClientProofStartupGate } from '../clientProofGate'

describe('clientProofGate', () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    document.body.innerHTML = '<div id="app"></div>'
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('does not block when proof mode is not enforce', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'audit')
    vi.stubEnv('PROD', true)
    expect(enforceClientProofStartupGate()).toBe(false)
    expect(document.querySelector('[data-tjg-client-proof-gate]')).toBeNull()
  })

  it('does not block non-production builds without Tauri runtime', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', false)
    expect(enforceClientProofStartupGate()).toBe(false)
  })

  it('does not block production enforce builds running in Tauri', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} } as unknown as Window & { __TAURI_INTERNALS__: unknown })
    expect(enforceClientProofStartupGate()).toBe(false)
  })

  it('blocks production enforce builds outside Tauri and renders an unsupported page', () => {
    vi.stubEnv('VITE_CLIENT_PROOF_MODE', 'enforce')
    vi.stubEnv('PROD', true)
    vi.stubGlobal('window', {} as unknown as Window & { __TAURI_INTERNALS__: unknown })

    expect(enforceClientProofStartupGate()).toBe(true)
    const gate = document.querySelector('[data-tjg-client-proof-gate="blocked"]')
    expect(gate).not.toBeNull()
    expect(gate?.getAttribute('role')).toBe('alert')
  })
})
