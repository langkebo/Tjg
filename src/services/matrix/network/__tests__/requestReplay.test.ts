import { describe, expect, it } from 'vitest'
import { createReplayableRequestPlan } from '../requestReplay'

function decodeBody(body: BodyInit | null | undefined): string {
  if (body instanceof ArrayBuffer) {
    return new TextDecoder().decode(body)
  }
  if (body instanceof Uint8Array) {
    return new TextDecoder().decode(body)
  }
  return String(body ?? '')
}

describe('createReplayableRequestPlan', () => {
  it('builds fresh headers for URL requests so each attempt can be signed independently', async () => {
    const plan = await createReplayableRequestPlan('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'GET',
      headers: { Authorization: 'Bearer access-token' }
    })

    expect(plan.normalized).toBe(true)
    expect(plan.replayable).toBe(true)
    const first = plan.buildInit()
    const second = plan.buildInit()
    expect(first).not.toBe(second)
    expect(first?.headers).not.toBe(second?.headers)
    const firstHeaders = first?.headers as Record<string, string> | undefined
    const secondHeaders = second?.headers as Record<string, string> | undefined
    if (firstHeaders && secondHeaders) {
      firstHeaders.Authorization = 'Bearer mutated'
      expect(secondHeaders.Authorization).toBe('Bearer access-token')
    }
  })

  it('replays a Request JSON body across attempts', async () => {
    const request = new Request('http://localhost:8008/_matrix/client/v3/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: { user: 'alice' } })
    })
    const plan = await createReplayableRequestPlan(request)

    expect(plan.normalized).toBe(true)
    expect(plan.replayable).toBe(true)
    const firstBody = plan.buildInit()?.body
    const secondBody = plan.buildInit()?.body
    expect(decodeBody(firstBody)).toBe('{"identifier":{"user":"alice"}}')
    expect(decodeBody(secondBody)).toBe('{"identifier":{"user":"alice"}}')
    expect(firstBody).not.toBe(secondBody)
  })

  it('replays form and upload bodies from init', async () => {
    const form = new FormData()
    form.append('username', 'alice')
    const formPlan = await createReplayableRequestPlan('http://localhost:8008/_matrix/client/v3/login', {
      method: 'POST',
      body: form
    })
    expect(formPlan.replayable).toBe(true)
    const firstFormRequest = new Request('http://localhost:8008/', formPlan.buildInit())
    const secondFormRequest = new Request('http://localhost:8008/', formPlan.buildInit())
    expect((await firstFormRequest.formData()).get('username')).toBe('alice')
    expect((await secondFormRequest.formData()).get('username')).toBe('alice')

    const file = new Blob(['upload-bytes'], { type: 'application/octet-stream' })
    const uploadPlan = await createReplayableRequestPlan('http://localhost:8008/_matrix/media/v3/upload', {
      method: 'PUT',
      body: file
    })
    expect(uploadPlan.replayable).toBe(true)
    expect(await new Request('http://localhost:8008/', uploadPlan.buildInit()).text()).toBe('upload-bytes')
    expect(await new Request('http://localhost:8008/', uploadPlan.buildInit()).text()).toBe('upload-bytes')
  })

  it('marks streaming bodies as non-replayable without buffering them', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('streamed'))
        controller.close()
      }
    })
    const plan = await createReplayableRequestPlan('http://localhost:8008/_matrix/client/v3/sync', {
      method: 'POST',
      body: stream,
      duplex: 'half'
    } as RequestInit)

    expect(plan.normalized).toBe(true)
    expect(plan.replayable).toBe(false)
    expect(plan.buildInit()?.body).toBe(stream)
  })

  it('does not buffer streaming Request bodies', async () => {
    // 永不关闭的流：若实现尝试整体缓冲会在测试超时，正确行为是直接标记不可重放并保留原请求
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('streamed-chunk'))
      }
    })
    const request = new Request('http://localhost:8008/_matrix/media/v3/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: stream,
      duplex: 'half'
    } as RequestInit)
    const plan = await createReplayableRequestPlan(request)

    expect(plan.normalized).toBe(false)
    expect(plan.replayable).toBe(false)
    expect(plan.originalInput).toBe(request)
  })

  it('marks an already consumed Request as non-replayable', async () => {
    const request = new Request('http://localhost:8008/_matrix/client/v3/login', {
      method: 'POST',
      body: '{"consumed":true}'
    })
    await request.text()
    const plan = await createReplayableRequestPlan(request)

    expect(plan.normalized).toBe(false)
    expect(plan.replayable).toBe(false)
  })
})
