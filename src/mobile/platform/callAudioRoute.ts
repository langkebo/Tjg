import { TauriCommand } from '@/enums'
import { hasTauriRuntime } from '@/utils/AppHarness'
import { isAndroid, isIOS } from '@/utils/PlatformConstants'
import { invokeSilently } from '@/utils/TauriInvokeHandler'

/**
 * 切换移动端通话音频路由。
 *
 * WebView 内无法直接切换听筒/扬声器，必须由原生控制：
 * Android 使用 `AudioManager`（通话模式 + `isSpeakerphoneOn`），
 * iOS 使用 `AVAudioSession`（`playAndRecord/voiceChat` + `overrideOutputAudioPort`）。
 * `active=true` 进入通话音频模式并按 `speakerOn` 选择输出设备；
 * `active=false` 恢复系统默认音频模式。非移动端 / 非 Tauri 环境静默跳过。
 */
export const setCallAudioRoute = (active: boolean, speakerOn: boolean): Promise<unknown> => {
  if (!(isAndroid() || isIOS()) || !hasTauriRuntime()) return Promise.resolve(null)
  return invokeSilently(TauriCommand.SET_CALL_AUDIO_ROUTE, { active, speakerOn })
}
