package com.tjg.app

import android.os.Bundle
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  private var appWebView: WebView? = null

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
    // 消息提示音/来电铃声由 JS 在收到事件时播放，没有用户手势也必须允许出声；
    // WebView 默认 mediaPlaybackRequiresUserGesture=true 会直接拒绝 play()。
    webView.settings.mediaPlaybackRequiresUserGesture = false
  }

  override fun onPause() {
    super.onPause()
    // G-06/G-07：Wry 默认在 Activity onPause 时暂停 WebView（JS 定时器与同步停摆），
    // 后台前台服务保持进程存活也收不到消息。这里恢复 JS 定时器与 WebView 运行态，
    // 配合 messageKeepAlive 前台服务在后台继续 Sliding Sync 并触发系统通知。
    appWebView?.resumeTimers()
    appWebView?.onResume()
  }

  override fun onResume() {
    super.onResume()
    appWebView?.onResume()
    appWebView?.resumeTimers()
  }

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
          // F-20：系统返回键先交给 Web 层逐级消费（关闭弹层 / 路由回退）；
          // Web 层返回 false 表示已在根 Tab 页，才走原有退出到系统行为。
          val webView = appWebView
          if (webView != null) {
            webView.evaluateJavascript(
              "(function(){try{return window.__TJG_ANDROID_BACK__ ? String(window.__TJG_ANDROID_BACK__()) : 'false'}catch(e){return 'false'}})()"
            ) { result ->
              if (result != "true" && result != "\"true\"") {
                exitToSystem()
              }
            }
            return
          }
          exitToSystem()
        }

        private fun exitToSystem() {
          if (!isEnabled) return
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
      }
    )
  }
}
