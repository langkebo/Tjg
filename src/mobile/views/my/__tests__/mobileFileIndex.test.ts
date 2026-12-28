import { describe, expect, it } from 'vitest'
import { MessageStatusEnum, MsgEnum } from '@/enums'
import { collectMobileFiles } from '../mobileFileIndex'

const makeMsg = (
  id: string,
  type: MsgEnum,
  overrides: { sendTime?: number; status?: MessageStatusEnum; body?: Record<string, unknown> } = {}
) =>
  ({
    message: {
      id,
      type,
      sendTime: overrides.sendTime ?? 100,
      status: overrides.status,
      body: { url: `mxc://hs/${id}`, fileName: `${id}.bin`, size: 10, ...overrides.body }
    }
  }) as never

describe('collectMobileFiles（F-21 移动端文件列表汇总）', () => {
  it('按会话汇总图片/视频/语音/文件，并过滤文本消息', () => {
    const files = collectMobileFiles(
      [
        [makeMsg('$img', MsgEnum.IMAGE, { sendTime: 10 }), makeMsg('$txt', MsgEnum.TEXT)],
        [makeMsg('$file', MsgEnum.FILE, { sendTime: 30 }), makeMsg('$voice', MsgEnum.VOICE, { sendTime: 20 })]
      ],
      new Set()
    )

    expect(files.map((f) => f.id)).toEqual(['$file', '$voice', '$img'])
    expect(files.map((f) => f.type)).toEqual(['document', 'audio', 'image'])
    expect(files[0].mxcUrl).toBe('mxc://hs/$file')
  })

  it('跨会话按消息 id 去重，跳过失败消息与本地已移除消息', () => {
    const files = collectMobileFiles(
      [
        [
          makeMsg('$dup', MsgEnum.IMAGE, { sendTime: 10 }),
          makeMsg('$fail', MsgEnum.IMAGE, { status: MessageStatusEnum.FAILED })
        ],
        [makeMsg('$dup', MsgEnum.IMAGE, { sendTime: 10 }), makeMsg('$removed', MsgEnum.IMAGE)]
      ],
      new Set(['$removed'])
    )

    expect(files.map((f) => f.id)).toEqual(['$dup'])
  })

  it('名称为空时回落到 body/文件名/消息 id', () => {
    const files = collectMobileFiles(
      [[makeMsg('$noName', MsgEnum.IMAGE, { body: { fileName: '', body: '', content: '' } })]],
      new Set()
    )

    expect(files[0].name).toBe('$noName')
  })
})
