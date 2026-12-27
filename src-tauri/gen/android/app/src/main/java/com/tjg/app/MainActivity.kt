package com.tjg.app

import android.os.Bundle
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    // D-43：HyperOS/MIUI 在系统权限框（如定位授权 GrantPermissionsActivity）上按返回时，
    // 会把返回事件同时派发给已失焦的底层 Activity。底层 Activity 直接 finish() 后会走
    // onDestroy → 移除 wry ActivityProxy，紧接着排队中的 WebView 消息命中
    // wry main_pipe.rs get_webview().unwrap() panic，进程退出。
    // 这里在失焦期间吞掉返回事件（交给系统弹框自行取消），持有焦点时保持原有返回行为。
    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          if (!hasWindowFocus()) {
            return
          }
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
      }
    )
  }
}
