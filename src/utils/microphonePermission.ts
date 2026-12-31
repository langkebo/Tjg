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

export function isMacNativeCameraPermission(): boolean {
  return hasTauriRuntime() && import.meta.env.TAURI_ENV_PLATFORM === 'darwin'
}

export async function ensureCameraPermission(): Promise<void> {
  if (!isMacNativeCameraPermission()) return
  const granted = await invoke<boolean>('ensure_camera_permission')
  if (!granted) {
    throw new Error('PermissionDenied: camera access denied')
  }
}

/**
 * 通话前按需申请采集权限：macOS 上 WKWebView 的 getUserMedia 不会可靠地弹出
 * 原生 TCC 授权，需先走 AVFoundation 授权（音频/视频各自独立）。
 */
export async function ensureCallMediaPermissions(options: { audio: boolean; video: boolean }): Promise<void> {
  if (!hasTauriRuntime() || import.meta.env.TAURI_ENV_PLATFORM !== 'darwin') return
  if (options.audio) {
    await ensureMicrophonePermission()
  }
  if (options.video) {
    await ensureCameraPermission()
  }
}
