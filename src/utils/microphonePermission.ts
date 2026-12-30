import { invoke } from '@tauri-apps/api/core'
import { hasTauriRuntime } from '@/utils/AppHarness'

/**
 * macOS 上 CoreAudio 在 TCC 拒绝后会返回静音流而不是报错，录音前需要显式
 * 通过 AVFoundation 授权状态确认/请求麦克风权限。
 */
export function isMacNativeMicrophonePermission(): boolean {
  return hasTauriRuntime() && import.meta.env.TAURI_ENV_PLATFORM === 'darwin'
}

export async function ensureMicrophonePermission(): Promise<void> {
  if (!isMacNativeMicrophonePermission()) return
  const granted = await invoke<boolean>('ensure_microphone_permission')
  if (!granted) {
    throw new Error('PermissionDenied: microphone access denied')
  }
}
