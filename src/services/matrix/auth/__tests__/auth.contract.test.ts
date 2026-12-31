/**
 * Auth service contract tests — MSW intercepts at the HTTP boundary.
 *
 * Unlike the unit tests in MatrixAuthService.test.ts which vi.mock the SDK
 * entirely, these tests use a REAL SDK client so URL construction, prefix
 * handling, and the /_matrix/client/v3 prefix actually execute.
 *
 * If a service method passes a fully-prefixed path (/_matrix/client/v3/...)
 * to client.http.authedRequest, the SDK will double-prepend the prefix,
 * producing /_matrix/client/v3/_matrix/client/v3/... — the MSW handler
 * won't match and the test will FAIL.
 */
import { createClient, type MatrixClient } from 'matrix-js-sdk'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupMswServer } from '~/tests/msw'
import { MatrixAuthService } from '../MatrixAuthService'

const HOMESERVER = 'https://hs.auth-contract.test'

// Track every URL that hits MSW
const seenUrls: string[] = []

// Create a REAL SDK client (not mocked)
let realClient: MatrixClient

// Mock MatrixClientService.getClient to return the real client
vi.mock('../../MatrixClientService', () => ({
  matrixClientService: {
    getClient: () => realClient,
    getHomeserverUrl: () => HOMESERVER,
    login: vi.fn()
  }
}))

vi.mock('@tauri-apps/plugin-log', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
}))

vi.mock('@/services/i18n', () => ({
  useI18nGlobal: () => ({ t: (key: string) => key })
}))

// 临时客户端（flows 探测）走运行时 endpoint 配置，指向本契约的 homeserver
vi.mock('@/services/backend/config', () => ({
  resolveMatrixRuntimeEndpointConfig: () => ({
    homeserverUrl: HOMESERVER,
    identityServerUrl: ''
  }),
  resolveMatrixSessionEndpointConfig: () => ({
    homeserverUrl: HOMESERVER,
    identityServerUrl: ''
  })
}))

/** 固定 fixture：服务端 /login 与 /register 声明的 flows（含未知 flow，供「透传不硬编码」断言） */
const LOGIN_FLOWS_FIXTURE = [
  { type: 'm.login.password' },
  { type: 'm.login.token' },
  { type: 'm.login.sso', identity_providers: [] },
  { type: 'm.login.password' }
]
const REGISTER_FLOWS_FIXTURE = [{ stages: ['m.login.email.identity', 'm.login.dummy'] }, { stages: ['m.login.dummy'] }]

setupMswServer(
  http.get(`${HOMESERVER}/_matrix/client/v3/account/whoami`, ({ request }) => {
    seenUrls.push(request.url)
    return HttpResponse.json({ user_id: '@test:hs.auth-contract.test', device_id: 'DEV1' })
  }),
  http.get(`${HOMESERVER}/_matrix/client/v3/capabilities`, ({ request }) => {
    seenUrls.push(request.url)
    return HttpResponse.json({ capabilities: {} })
  }),
  http.post(`${HOMESERVER}/_matrix/client/v3/logout`, ({ request }) => {
    seenUrls.push(request.url)
    return HttpResponse.json({})
  }),
  http.get(`${HOMESERVER}/_matrix/client/v3/login`, ({ request }) => {
    seenUrls.push(request.url)
    return HttpResponse.json({ flows: LOGIN_FLOWS_FIXTURE })
  }),
  http.post(`${HOMESERVER}/_matrix/client/v3/register`, ({ request }) => {
    seenUrls.push(request.url)
    return HttpResponse.json({ session: 'register-session', flows: REGISTER_FLOWS_FIXTURE }, { status: 401 })
  })
)

describe('MatrixAuthService URL construction contract (real SDK + msw)', () => {
  beforeEach(() => {
    seenUrls.length = 0
    realClient = createClient({
      baseUrl: HOMESERVER,
      accessToken: 'contract-at',
      userId: '@test:hs.auth-contract.test',
      deviceId: 'DEV1'
    }) as any
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('whoami hits /_matrix/client/v3/account/whoami exactly once (no duplication)', async () => {
    await MatrixAuthService.whoami()

    const whoamiCalls = seenUrls.filter((u) => u.includes('/whoami'))
    expect(whoamiCalls).toHaveLength(1)
    expect(whoamiCalls[0]).toBe(`${HOMESERVER}/_matrix/client/v3/account/whoami`)
  })

  it('logout hits /_matrix/client/v3/logout exactly once (no duplication)', async () => {
    await MatrixAuthService.logout()

    const logoutCalls = seenUrls.filter((u) => u.includes('/logout'))
    expect(logoutCalls).toHaveLength(1)
    expect(logoutCalls[0]).toBe(`${HOMESERVER}/_matrix/client/v3/logout`)
  })
})

describe('MatrixAuthService auth flows contract (real SDK + msw)', () => {
  beforeEach(() => {
    seenUrls.length = 0
    realClient = createClient({
      baseUrl: HOMESERVER,
      accessToken: 'contract-at',
      userId: '@test:hs.auth-contract.test',
      deviceId: 'DEV1'
    }) as any
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('getLoginFlowTypes hits /login and passes through server-declared types (deduped, order kept)', async () => {
    const types = await MatrixAuthService.getLoginFlowTypes()

    expect(types).toEqual(['m.login.password', 'm.login.token', 'm.login.sso'])
    expect(seenUrls.filter((u) => u.endsWith('/_matrix/client/v3/login'))).toHaveLength(1)
  })

  it('getRegistrationFlows hits /register and passes through server-declared stages without hardcoding', async () => {
    const flows = await MatrixAuthService.getRegistrationFlows()

    expect(flows).toEqual(REGISTER_FLOWS_FIXTURE)
    expect(seenUrls.filter((u) => u.endsWith('/_matrix/client/v3/register'))).toHaveLength(1)
  })
})
