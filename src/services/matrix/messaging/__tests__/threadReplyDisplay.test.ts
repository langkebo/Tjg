import type { MatrixClient } from 'matrix-js-sdk'
import { describe, expect, it, vi } from 'vitest'
import { decryptThreadReply } from '../threadReplyDisplay'
import type { ThreadReplyResponse } from '../threadTypes'

const encryptedReply: ThreadReplyResponse = {
  event_id: '$reply',
  thread_id: '$root',
  room_id: '!room:example.com',
  sender: '@alice:example.com',
  content: {
    algorithm: 'm.megolm.v1.aes-sha2',
    ciphertext: 'cipher',
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' }
  },
  origin_server_ts: 1000,
  in_reply_to_event_id: null,
  is_edited: false,
  is_redacted: false
}

describe('decryptThreadReply', () => {
  it('decrypts megolm thread reply content through the SDK event decrypter', async () => {
    const client = {
      decryptEventIfNeeded: vi.fn(async (event: { getContent: () => unknown }) => {
        event.getContent = () => ({ msgtype: 'm.text', body: '解密后的回复' })
      })
    } as unknown as MatrixClient

    const result = await decryptThreadReply(client, '!room:example.com', encryptedReply)

    expect(client.decryptEventIfNeeded).toHaveBeenCalledTimes(1)
    expect(result.content.body).toBe('解密后的回复')
  })

  it('marks replies that remain encrypted as decryption failures for display', async () => {
    const client = { decryptEventIfNeeded: vi.fn() } as unknown as MatrixClient
    const result = await decryptThreadReply(client, '!room:example.com', encryptedReply)

    expect(result.content.ciphertext).toBe('cipher')
  })

  it('returns plaintext reply unchanged without calling the SDK decrypter', async () => {
    const client = {
      decryptEventIfNeeded: vi.fn()
    } as unknown as MatrixClient
    const plain = { ...encryptedReply, content: { msgtype: 'm.text', body: '明文回复' } }

    const result = await decryptThreadReply(client, '!room:example.com', plain)

    expect(result).toBe(plain)
    expect(client.decryptEventIfNeeded).not.toHaveBeenCalled()
  })
})
