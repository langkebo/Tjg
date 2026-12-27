import type {
  ClientInstallation,
  ClientInstallationList,
  ClientInstallationRevokeResult
} from '../../AdminClientInstallationsService'

export function makeClientInstallation(overrides: Partial<ClientInstallation> = {}): ClientInstallation {
  return {
    install_id: 'inst-1',
    user_id: '@alice:example.org',
    platform: 'darwin',
    app_version: '1.0.0',
    key_id: 'key-1',
    algorithm: 'ed25519',
    status: 'active',
    created_at: '2026-12-27T00:00:00Z',
    last_seen_at: '2026-12-27T01:00:00Z',
    revoked_at: null,
    revoke_reason: null,
    ...overrides
  }
}

export function makeClientInstallationList(overrides: Partial<ClientInstallationList> = {}): ClientInstallationList {
  return {
    client_installations: [makeClientInstallation()],
    total_count: 1,
    offset: 0,
    limit: 50,
    ...overrides
  }
}

export function makeClientInstallationRevokeResult(
  overrides: Partial<ClientInstallationRevokeResult> = {}
): ClientInstallationRevokeResult {
  return { install_id: 'inst-1', revoked: true, ...overrides }
}
