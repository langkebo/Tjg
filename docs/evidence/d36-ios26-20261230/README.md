# D-36 iOS 26.3 模拟机近似复验证据归档（2026-12-30）

> 对应记录：
> - `docs/testing/Task15-双端验收执行记录-2026-12-22.md` §99.30
> - `docs/testing/全平台验收执行记录-2026-12-26.md` §39
> - 缺陷台账：`docs/testing/项目问题清单与下一步执行计划-2026-12-23.md` §79.32
>
> **结论：D-36 仍可复现 → FAIL，维持开放（P1）。** 本轮为 iOS 26.3.1 模拟机近似复验（本机无 iOS 17 runtime），不替代 iOS 17 / 物理真机结论。

## 1. 环境

| 项 | 值 |
| :--- | :--- |
| 模拟器 | `T15Test`，UDID `6286DFE8-F551-4BBA-AA1B-35D176D3743A` |
| 系统 | iOS 26.3.1 Simulator runtime `23D8133`（Booted） |
| 工具链 | Xcode 27.3 / Swift 6.4.4 |
| 后端 | 本地 synapse-rust，`http://127.0.0.1:8008` |
| 账号 | `testuser1`（普通用户） |
| 构建 | 当前仓库代码手工 Debug 构建（见 §3） |

说明：`https://matrix.test` 在模拟器内 Rust `RuntimeFetch` 登录失败（`error sending request for url`；`simctl keychain add-root-cert ~/Library/Application Support/mkcert/rootCA.pem` 后仍失败，疑似 rustls 不信任 mkcert 根证书），故 homeserver 改用 `http://127.0.0.1:8008`。

## 2. 复验方法

1. 全新安装（`simctl terminate` + `uninstall` + `install`），启动应用后由临时注入脚本完成：
   - 填写移动端登录表单（`form[data-testid="mobile-login-form"]`、`input[name="username"|"password"]`、`[data-testid="mobile-login-submit"]`）；
   - 等待会话列表，搜索框输入 `e2e`，点击目标会话行；
   - 运行 A 目标为加密房 `e2e-live-encrypted`（roomId `!LgzqyHum8bLR5ksaGWJDvfMzlxOTTpmOcR2WvhvC1JE`）；运行 B 为明文对照房 `e2e-live-room`；
   - 进度写入页面 HUD 与 localStorage，操作日志由 Tauri 日志插件输出到 oslog。
2. 全程 `xcrun simctl spawn <udid> log stream --style compact --level debug --predicate 'process == "Tjg"'` 采集应用日志，并收集 `~/Library/Logs/DiagnosticReports/com.apple.WebKit.WebContent-*.ips`。
3. 注入脚本（`public/__d36.js` 与 `index.html` 临时标签）为本地构建取证手段，**不进仓库**；构建完成后已还原并重跑干净 `pnpm vite build`。

## 3. 构建链路（未改仓库源码/配置）

1. `pnpm tauri ios build` 在 Xcode 27.3 下失败：`failed to archive iOS app: Xcode Simulator SDK 27.3 is not installed, please open Xcode`。
2. 手工链路：
   - `TAURI_ENV_PLATFORM=ios TAURI_ENV_DEBUG=true VITE_HOMESERVER_URL=http://127.0.0.1:8008 VITE_IDENTITY_SERVER_URL=http://127.0.0.1:8008 pnpm vite build`
   - `cargo build --config 'patch.crates-io.swift-rs.path="/tmp/swift-rs-patched"' --manifest-path src-tauri/Cargo.toml --lib --target aarch64-apple-ios-sim`（`/tmp` 本地修补 swift-rs 1.0.7 以兼容 Swift 6.4.4：`--triple`、iOS 最低版本 15.0、静态库搜索路径；未改仓库 Cargo 配置）
   - 复制 `src-tauri/target/aarch64-apple-ios-sim/debug/libtjg_app_lib.a` → `src-tauri/gen/apple/Externals/arm64/debug/libapp.a`
   - 临时将 `src-tauri/gen/apple/tjg.xcodeproj/project.pbxproj` 中含 `pnpm tauri ios xcode-script` 的 shellScript 替换为 `echo rust-script-skipped`（直接 xcodebuild 时 Tauri CLI WebSocket 不可用），`xcodebuild -workspace src-tauri/gen/apple/tjg.xcworkspace -scheme tjg_iOS -configuration debug -sdk iphonesimulator -destination 'platform=iOS Simulator,id=6286DFE8-F551-4BBA-AA1B-35D176D3743A' -derivedDataPath /tmp/d36_dd CODE_SIGNING_ALLOWED=NO build`，构建后从备份恢复 pbxproj 并确认无 diff。
3. 构建副产物已还原：`src-tauri/Cargo.lock`、`src-tauri/gen/schemas/acl-manifests.json` 已 `git checkout` 恢复；未 commit/push，未放宽 ratchet/file-size 基线。

## 4. 运行 A：加密房 `e2e-live-encrypted`（全新安装）

| 时间 (UTC+8) | 事件 | 来源 |
| :--- | :--- | :--- |
| 18:16:40.726 | 启动，无持久会话 `[SESSION] No active user marker` | 应用日志 |
| 18:16:42.532 | `[WindowSessionReady] 窗口会话状态: no-session` | 应用日志 |
| 18:16:43.199 | `[MatrixConnection] 连接状态已更新: CONNECTED` | 应用日志 |
| 18:16:43.235 | `[SyncManager] Sliding Sync created (network=wifi, rooms=50, timeline=10, ...)` | 应用日志 |
| 18:16:43.535 | `[App] Cold-start session recovered on attempt 2` | 应用日志 |
| 18:16:49.521 | `[ChatMessageLoading] [changeRoom] 开始切换房间`（进入 `!LgzqyHum...`） | 应用日志 |
| 18:16:49.615 / .619 | `RuntimeFetch` `POST /_matrix/vendor/v1/keys/rotation/check` → 403、`.../status` → 403（背景告警，与崩溃无直接因果证据） | 应用日志 |
| **18:16:49.905** | `[D-36] iOS WebContent process terminated (count=1), reloading webview=mobile-home` | 应用日志 |
| 18:16:50.104 | `Firing exit handlers for 75893 ... signal(2) code:SIGBUS(10)` | runningboard |
| **18:16:50.107** | `[D-36] iOS WebContent process terminated (count=2), reloading webview=mobile-home` | 应用日志 |
| 18:16:50.195 / .196 | `Could not acquire assertion for extension ... extensionKit.errorDomain Code=2`；`Error launching process, description '未能完成操作。（com.apple.extensionKit.errorDomain错误4。）'` | WebKit |

- 随后页面持续白屏超过 60 秒（`run-a-encrypted-room/white-screen-after-crash.png`），本轮自动重载未恢复。

### 崩溃报告

- `run-a-encrypted-room/com.apple.WebKit.WebContent-2026-12-30-181652.ips`（进程崩溃报告，56 KB）
  - `EXC_BAD_ACCESS` / `SIGBUS` / `KERN_PROTECTION_FAILURE at 0x00000004003a6fc8`
  - faultingThread = 5（JITWorklist 线程）
  - 栈：`JavaScriptCore JSC::CodeOrigin::approximateHash` ← `JSC::ICStatusContext::get` ← `JSC::CallLinkStatus::computeFor` ← `JSC::DFG::ByteCodeParser::parseBlock` / `parseCodeBlock` / `handleCallVariant`（DFG JIT 编译线程）
- 重启失败崩溃报告（WebContent 进程启动早期）：
  - `com.apple.WebKit.WebContent-2026-12-30-181650.0003.ips`
  - `com.apple.WebKit.WebContent-2026-12-30-1816503.ips`
  - 特征：`EXC_BAD_ACCESS SIGBUS KERN_PROTECTION_FAILURE at 0x180000058`，栈 `dyld_sim DyldSharedCache::getUUID` ← `ProcessConfig`；对应日志 `Error launching process ... extensionKit.errorDomain错误4`。

## 5. 运行 B：明文对照房 `e2e-live-room`（全新安装）

- 未走到点击房间，登录后初始同步/密钥请求阶段即崩溃：

| 时间 (UTC+8) | 事件 | 来源 |
| :--- | :--- | :--- |
| 18:18:46.303 | `[WindowSessionReady] 窗口会话状态: no-session` | 应用日志 |
| 18:18:47.030 | `[SyncManager] Sliding Sync created` | 应用日志 |
| 18:18:48.5 ~ 49.7 | `[MatrixCryptoService] 已发送标准 m.room_key_request`（多条） | 应用日志 |
| **18:18:49.969** | `[D-36] iOS WebContent process terminated (count=1), reloading webview=mobile-home` | 应用日志 |
| 18:18:50.098 | `Error launching process ... extensionKit.errorDomain错误4` | WebKit |

- `run-b-plain-room/com.apple.WebKit.WebContent-2026-12-30-181851.ips`：
  - `EXC_BAD_ACCESS SIGBUS KERN_PROTECTION_FAILURE at 0x4002f0548`
  - 栈：`JavaScriptCore JSC::JSRopeString::resolveToBuffer<unsigned char>` ← `JSRopeString::resolveRopeToAtomString` ← `operationGetByValOptimize`
- 重启崩溃报告：`com.apple.WebKit.WebContent-2026-12-30-181850.ips`、`com.apple.WebKit.WebContent-2026-12-30-181850.000.ips`（同为 `dyld_sim DyldSharedCache::getUUID`）。
- 因未进入明文房，未完成发送/解密展示对照。

## 6. 判定与限制

- **判定：D-36 FAIL，维持开放（P1）**。当前代码 + iOS 26.3.1 模拟器上，登录后初始同步/进入加密房阶段仍触发 WebContent JSC `EXC_BAD_ACCESS/SIGBUS` 崩溃，且自动重载恢复失败并白屏；未完成加密房内收发/解密验证，不满足关闭条件。
- 限制：
  - 这是 iOS 26.3.1 模拟机近似复验，不是 iOS 17 / 物理真机结论；本机无 iOS 17 runtime（见全平台执行记录 §38）。
  - 因本机 Device Hub 合成点击无效，UI 由临时注入脚本驱动（仅模拟输入/点击）；崩溃发生在应用自身加密/同步/渲染期间 WebContent 进程的 JSC 线程。后续关闭仍需 iOS 17 模拟机或真机纯手工/XCUITest 复验。
  - 构建使用了 `/tmp` 本地 swift-rs 修补与临时跳过 Tauri CLI 的 xcode-script 阶段，均未进入仓库配置；构建环境差异已在记录中显式标注。

## 7. 文件清单

```
docs/evidence/d36-ios26-20261230/
├── README.md                         本归档说明
├── run-a-encrypted-room/
│   ├── key-events.log                关键日志摘录（13 行，含 18:16:49.905 / 50.107 两次终止与启动失败）
│   ├── com.apple.WebKit.WebContent-2026-12-30-181652.ips        进程崩溃报告（JSC DFG JITWorklist 线程）
│   ├── com.apple.WebKit.WebContent-2026-12-30-181650.0003.ips   重启崩溃报告（dyld_sim getUUID）
│   ├── com.apple.WebKit.WebContent-2026-12-30-1816503.ips       重启崩溃报告（dyld_sim getUUID）
│   └── white-screen-after-crash.png  两次重载失败后白屏现场截图
└── run-b-plain-room/
    ├── key-events.log                关键日志摘录（8 行，含 18:18:49.969 终止与启动失败）
    ├── com.apple.WebKit.WebContent-2026-12-30-181851.ips        进程崩溃报告（JSRopeString / getByVal）
    ├── com.apple.WebKit.WebContent-2026-12-30-181850.ips        重启崩溃报告（dyld_sim getUUID）
    └── com.apple.WebKit.WebContent-2026-12-30-181850.000.ips    重启崩溃报告（dyld_sim getUUID）
```

原始完整日志（3.2 MB `app-crash-encrypted.log` 与运行 B `app3.log`）与构建日志保留在 `/tmp/d36_run/`、`/tmp/d36_*.log` 供本机复核，不随仓库入库。
