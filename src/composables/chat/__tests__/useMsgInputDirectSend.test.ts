import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import type { EncryptedAttachmentFile } from '@/services/matrix/crypto/MatrixAttachmentEncryptionService'
import type { MessageType } from '@/stores/domains/chat/chat'
import type { VoiceUploadResult } from '../msgInputTypes'
import { useMsgInputDirectSend } from '../useMsgInputDirectSend'

vi.mock('@/services/i18n', () => ({
  useI18nGlobal: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({
    showFeedback: vi.fn()
  })
}))

vi.mock('@/composables/common/useMitt', () => ({
  useMitt: {
    emit: vi.fn()
  }
}))

const makeEncryptedFile = (): EncryptedAttachmentFile => ({
  url: 'mxc://matrix.test/encrypted-voice',
  key: { alg: 'A256CTR', key_ops: ['encrypt', 'decrypt'], kty: 'oct', k: 'k', ext: true },
  iv: 'iv',
  hashes: { sha256: 'hash' },
  v: 'v2'
})

const createContext = (uploadResult: VoiceUploadResult) => {
  const pushMsg = vi.fn().mockResolvedValue(undefined)
  const updateMsg = vi.fn()
  const uploadVoiceToMatrix = vi.fn().mockResolvedValue(uploadResult)
  const sendWithTracking = vi.fn().mockResolvedValue(undefined)

  const directSend = useMsgInputDirectSend({
    reply: ref({ avatar: '', accountName: '', content: '', key: '', imgCount: 0 }),
    userUid: ref('@me:matrix.test'),
    globalStore: { currentSessionRoomId: '!room:matrix.test' },
    groupStore: {
      userList: [],
      getUserInfo: vi.fn(() => ({ name: 'Me', avatar: '' }))
    },
    chatStore: {
      pushMsg,
      updateMsg,
      updateSessionLastActiveTime: vi.fn()
    },
    sendWithTracking,
    uploadVoiceToMatrix,
    isBurnAfterRead: computed(() => false),
    burnDuration: computed(() => 30)
  })

  return { directSend, pushMsg, updateMsg, uploadVoiceToMatrix, sendWithTracking }
}

const voiceData = {
  localPath: 'cache/@me_matrix.test/audio/908671586e28556dd3612af55132a14b.mp3',
  size: 1200,
  duration: 2,
  filename: 'voice.mp3',
  type: 'audio/mpeg'
}

describe('useMsgInputDirectSend sendVoiceDirect', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('乐观语音消息不写入 asset:// 相对路径，而是保留 localPath 供本地播放', async () => {
    const { directSend, pushMsg, updateMsg, sendWithTracking } = createContext({
      httpUrl: 'http://matrix.test/_matrix/media/voice.mp3',
      mxcUrl: 'mxc://matrix.test/voice'
    })

    let optimisticBody: Record<string, unknown> | undefined
    pushMsg.mockImplementationOnce((message: MessageType) => {
      optimisticBody = { ...message.message.body }
      return Promise.resolve()
    })

    await directSend.sendVoiceDirect(voiceData)

    expect(optimisticBody?.url).toBe('')
    expect(String(optimisticBody?.url)).not.toContain('asset://')
    expect(optimisticBody?.localPath).toBe(voiceData.localPath)

    const finalBody = updateMsg.mock.calls.at(-1)?.[0]?.body as {
      url?: string
      mxcUrl?: string
      localPath?: string
    }
    expect(finalBody.url).toBe('http://matrix.test/_matrix/media/voice.mp3')
    expect(finalBody.mxcUrl).toBe('mxc://matrix.test/voice')
    expect(finalBody.localPath).toBe(voiceData.localPath)
    expect(sendWithTracking).toHaveBeenCalled()
  })

  it('加密语音上传后保留 localPath 并写入 encryptedFile', async () => {
    const encryptedFile = makeEncryptedFile()
    const { directSend, updateMsg } = createContext({
      encryptedFile
    })

    await directSend.sendVoiceDirect(voiceData)

    const finalBody = updateMsg.mock.calls.at(-1)?.[0]?.body as {
      url?: string
      localPath?: string
      encryptedFile?: EncryptedAttachmentFile
    }
    expect(finalBody.url).toBe('')
    expect(finalBody.localPath).toBe(voiceData.localPath)
    expect(finalBody.encryptedFile).toEqual(encryptedFile)
  })
})
