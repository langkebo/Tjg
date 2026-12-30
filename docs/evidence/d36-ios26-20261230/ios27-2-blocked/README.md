# D-36 iOS 27.2 模拟器对照结果（2026-12-30）

## 环境

- 设备：iOS 27.2 模拟器 iPhone 18 Pro（UDID `54FC3505-DF69-47EC-8B39-E5CD30713742`）
- App：与 iOS 26.3.1 debug 复验相同的 `com.tjg.ios` 包（`DTSDKName = iphonesimulator27.3`，`MinimumOSVersion = 15.0`，`Info.plist` 无 `UIApplicationSceneManifest`）

## 结果：BLOCKED（环境/SDK 生命周期不兼容）

- 安装成功，但启动即退出；系统日志报：
  `Application failed to launch: UIScene life cycle is required for apps built with this SDK.`（见 `oslog-excerpt.txt`）
- 进程在 launch 后立即消失，未进入 WebView，也未产生任何 JSC/加密房相关日志。
- 因此本轮无法得到 iOS 27.2 与 iOS 26.3.1 的 JSC 对照结果；这是 Xcode 27.3 SDK 要求 UIScene 生命周期、而当前 Tauri iOS 工程模板未提供 `UIApplicationSceneManifest`/SceneDelegate 导致的启动阻塞，不是应用 JSC 行为差异。
- 若要完成 27.2 对照，需要为 iOS 工程补 UIScene 生命周期改造，或改用较低版本 Xcode/SDK 构建；本轮未改动工程生命周期。
