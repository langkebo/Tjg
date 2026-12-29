/**
 * SDK `MediaManager.downloadContent` 覆盖范围验证（P1-6 / s3-3 收敛评估）。
 *
 * 用真实 SDK + MSW 验证三件事，为「保留 `downloadRaw`」的结论留证：
 * 1. 签名 URL 走 `download_signed` 且不附 `Authorization`；
 * 2. 外部直链在 `allowDirectLinks` 下可直连且不附 `Authorization`；
 * 3. 默认走 MSC3916 鉴权媒体端点，404 直接抛错，不回退旧端点或 query token；
 * 4. 显式 `useAuthentication: false` 才走旧未认证端点且不附带 token。
 */
import { HttpResponse, http } from 'msw'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { setupMswServer } from '@/../tests/msw'
import { createClient, initializeManagerExtensions, type MatrixClient } from '@/services/matrix/sdk'

const HOMESERVER = 'https://hs.example.com'
const ACCESS_TOKEN = 'coverage-access-token'
const BINARY_BODY = new Uint8Array([1, 2, 3, 4])

interface RecordedRequest {
  url: string
  authorization: string | null
}

const requests: RecordedRequest[] = []

function record(request: Request): RecordedRequest {
  const entry = { url: request.url, authorization: request.headers.get('authorization') }
  requests.push(entry)
  return entry
}

function binaryResponse() {
  return new HttpResponse(BINARY_BODY, {
    headers: { 'content-type': 'application/octet-stream' }
  })
}

setupMswServer(
  http.get(`${HOMESERVER}/_matrix/media/v3/download_signed/:server/:mediaId`, ({ request }) => {
    record(request)
    return binaryResponse()
  }),
  http.get(`${HOMESERVER}/_matrix/media/v3/download/:server/:mediaId`, ({ request }) => {
    const entry = record(request)
    if (entry.url.endsWith('/missing')) {
      return HttpResponse.json({ errcode: 'M_NOT_FOUND', error: 'Not found' }, { status: 404 })
    }
    return binaryResponse()
  }),
  http.get(`${HOMESERVER}/_matrix/client/v1/media/download/:server/:mediaId`, ({ request }) => {
    const entry = record(request)
    if (entry.url.endsWith('/missing')) {
      return HttpResponse.json({ errcode: 'M_NOT_FOUND', error: 'Not found' }, { status: 404 })
    }
    return binaryResponse()
  }),
  http.get('https://cdn.example.com/files/:name', ({ request }) => {
    record(request)
    return binaryResponse()
  })
)

describe('SDK MediaManager.downloadContent coverage', () => {
  let client: MatrixClient

  beforeAll(async () => {
    await initializeManagerExtensions()
  })

  beforeEach(() => {
    requests.length = 0
    client = createClient({
      baseUrl: HOMESERVER,
      accessToken: ACCESS_TOKEN,
      userId: '@test:hs.example.com',
      deviceId: 'DEV1'
    })
  })

  it('downloads signed media via download_signed without Authorization header', async () => {
    const result = await client
      .getMediaManager()
      .downloadContent('mxc://hs.example.com/media123', { signature: 'sig-abc', timestamp: 1_700_000_000 })

    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe(
      `${HOMESERVER}/_matrix/media/v3/download_signed/hs.example.com/media123?signature=sig-abc&expires=1700000000`
    )
    expect(requests[0].authorization).toBeNull()
    expect(Array.from(result.data)).toEqual([1, 2, 3, 4])
    expect(result.contentType).toBe('application/octet-stream')
  })

  it('downloads external direct links without Authorization header', async () => {
    const externalUrl = 'https://cdn.example.com/files/report.bin'
    const result = await client.getMediaManager().downloadContent(externalUrl, { allowDirectLinks: true })

    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe(externalUrl)
    expect(requests[0].authorization).toBeNull()
    expect(result.url).toBe(externalUrl)
    expect(Array.from(result.data)).toEqual([1, 2, 3, 4])
  })

  it('throws on 404 from the default authenticated media endpoint without query token or legacy fallback', async () => {
    const error = await client
      .getMediaManager()
      .downloadContent('mxc://hs.example.com/missing')
      .then(
        () => null,
        (rejected: unknown) => rejected
      )

    expect((error as { httpStatus?: number } | null)?.httpStatus).toBe(404)
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe(`${HOMESERVER}/_matrix/client/v1/media/download/hs.example.com/missing`)
    expect(requests[0].authorization).toBe(`Bearer ${ACCESS_TOKEN}`)
    expect(requests.some((entry) => entry.url.includes('/_matrix/media/v3/download/'))).toBe(false)
    expect(requests.some((entry) => entry.url.includes('access_token='))).toBe(false)
  })

  it('uses the legacy unauthenticated endpoint only when useAuthentication is false', async () => {
    const error = await client
      .getMediaManager()
      .downloadContent('mxc://hs.example.com/missing', { useAuthentication: false })
      .then(
        () => null,
        (rejected: unknown) => rejected
      )

    expect((error as { httpStatus?: number } | null)?.httpStatus).toBe(404)
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe(`${HOMESERVER}/_matrix/media/v3/download/hs.example.com/missing`)
    expect(requests[0].authorization).toBeNull()
    expect(requests.some((entry) => entry.url.includes('/_matrix/client/v1/media/download/'))).toBe(false)
  })
})
