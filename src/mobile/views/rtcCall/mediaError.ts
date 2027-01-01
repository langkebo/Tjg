/** 媒体设备（麦克风/相机）启动失败的分类，用于把浏览器错误名转成可读引导 */
type MediaErrorKind = 'permission_denied' | 'device_not_found' | 'device_busy' | 'unknown'

/** 错误文案面向的设备目标：音频通话只涉及麦克风，视频通话两者都涉及 */
export type MediaErrorTarget = 'mic' | 'camera' | 'av'

interface MediaErrorText {
  messageKey: string
  guideKey?: string
}

export function classifyMediaError(err: unknown): MediaErrorKind {
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return 'permission_denied'
    case 'NotFoundError':
      return 'device_not_found'
    case 'NotReadableError':
      return 'device_busy'
    default: {
      // SDK 有时只抛出普通 Error（丢失 name），退化为按消息特征分类，确保权限拒绝仍给出权限引导
      const message =
        typeof err === 'object' && err !== null && 'message' in err
          ? String((err as { message?: unknown }).message ?? '')
          : ''
      if (/notallowed|permission\s*(denied|dismissed)|permission denied by user/i.test(message)) {
        return 'permission_denied'
      }
      if (/notfound|no device|device not found/i.test(message)) return 'device_not_found'
      if (/notreadable|device.*(busy|in use)|could not start|track start/i.test(message)) return 'device_busy'
      return 'unknown'
    }
  }
}

export function resolveMediaErrorText(kind: MediaErrorKind, target: MediaErrorTarget): MediaErrorText {
  if (kind === 'permission_denied') {
    if (target === 'mic') {
      return {
        messageKey: 'voip.errors.mic_permission_denied',
        guideKey: 'voip.errors.mic_permission_guide'
      }
    }
    if (target === 'camera') {
      return {
        messageKey: 'voip.errors.camera_permission_denied',
        guideKey: 'voip.errors.camera_permission_guide'
      }
    }
    return {
      messageKey: 'voip.errors.media_permission_denied',
      guideKey: 'voip.errors.media_permission_guide'
    }
  }
  if (kind === 'device_not_found') {
    return {
      messageKey:
        target === 'mic'
          ? 'voip.errors.mic_not_found'
          : target === 'camera'
            ? 'voip.errors.camera_not_found'
            : 'voip.errors.media_not_found'
    }
  }
  if (kind === 'device_busy') {
    return {
      messageKey:
        target === 'mic'
          ? 'voip.errors.mic_busy'
          : target === 'camera'
            ? 'voip.errors.camera_busy'
            : 'voip.errors.media_busy'
    }
  }
  return { messageKey: 'voip.errors.media_failed' }
}
