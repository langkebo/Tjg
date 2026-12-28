import { describe, expect, it, vi } from 'vitest'
import { decryptRoomFilePage } from '../roomFileEventDecrypt'

vi.mock('@/services/matrix/sdk', () => ({
  MatrixEvent: class {
    private readonly raw: Record<string, unknown>
    constructor(raw: Record<string, unknown>) {
      this.raw = raw
    }
    getId(): string {
      return String(this.raw.event_id ?? '')
    }
    getSender(): string {
      return String(this.raw.sender ?? '')
    }
    getTs(): number {
      return Number(this.raw.origin_server_ts ?? 0)
    }
    getType(): string {
      return String(this.raw.decryptedType ?? this.raw.type ?? '')
    }
    getContent(): Record<string, unknown> {
      return (this.raw.decryptedContent ?? this.raw.content ?? {}) as Record<string, unknown>
    }
  }
}))

const encryptedEvent = {
  event_id: '$enc',
  sender: '@u:hs',
  origin_server_ts: 100,
  type: 'm.room.encrypted',
  content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'xxx' }
}

describe('decryptRoomFilePage（F-21 E2EE 附件分页解密）', () => {
  it('把 m.room.encrypted 解密为明文 m.room.message 供文件归一化使用', async () => {
    const decryptedContent = { msgtype: 'm.image', body: 'photo.png', url: 'mxc://hs/a' }
    const client = {
      getCrypto: () => ({}),
      decryptEventIfNeeded: vi.fn(async (event: unknown) => {
        const internal = event as { raw: Record<string, unknown> }
        internal.raw.decryptedType = 'm.room.message'
        internal.raw.decryptedContent = decryptedContent
      })
    }

    const page = (await decryptRoomFilePage(client as never, '!room:hs', {
      chunk: [encryptedEvent],
      end: 'tok'
    })) as { chunk: Array<Record<string, unknown>>; end: string }

    expect(page.end).toBe('tok')
    expect(page.chunk[0].type).toBe('m.room.message')
    expect(page.chunk[0].content).toEqual(decryptedContent)
  })

  it('无解密能力时原样返回分页', async () => {
    const raw = { chunk: [encryptedEvent], end: null }
    const client = { getCrypto: () => null, decryptEventIfNeeded: vi.fn() }

    expect(await decryptRoomFilePage(client as never, '!room:hs', raw)).toEqual(raw)
  })

  it('单条解密失败时保留原事件，不抛错', async () => {
    const client = {
      getCrypto: () => ({}),
      decryptEventIfNeeded: vi.fn(async () => {
        throw new Error('no key')
      })
    }
    const raw = { chunk: [encryptedEvent], end: null }
    const page = (await decryptRoomFilePage(client as never, '!room:hs', raw)) as {
      chunk: Array<Record<string, unknown>>
    }

    expect(page.chunk[0].type).toBe('m.room.encrypted')
  })
})
