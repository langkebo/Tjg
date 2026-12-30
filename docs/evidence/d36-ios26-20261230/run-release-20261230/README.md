# D-36 iOS 26.3.1模拟器 release 配置复测（2026-12-30）

## 环境与构建

- 设备：iOS 26.3.1 模拟器 `T15Test`（UDID `6286DFE8-F551-4BBA-AA1B-35D176D3743A`，iPhone 17 Pro）
- App：`com.tjg.ios`，`DTSDKName = iphonesimulator27.3`，`MinimumOSVersion = 15.0`
- 前端：`VITE_HOMESERVER_URL=http://127.0.0.1:8008 VITE_IDENTITY_SERVER_URL=http://127.0.0.1:8008 TAURI_ENV_PLATFORM=ios pnpm vite build`（production）
- Rust：`cargo build --release --target aarch64-apple-ios-sim --lib`（产物 `libtjg_app_lib.a` 复制为 `Externals/arm64/release/libapp.a`）
- Swift 桥接库说明：`swift-rs 1.x` 在 Xcode 27.3 的 release 编译下把 `@_cdecl` 导出符号内部化（`nm` 为本地符号 `t`），导致 Rust release 最终链接缺符号；本次通过本地临时补丁让 Swift 包以 debug 配置编译并链接，未改仓库 Cargo 配置。因此本次为「Vue production + Rust release + 调试 Swift 胶水库」复测。
- Xcode：`xcodebuild -workspace src-tauri/gen/apple/tjg.xcworkspace -scheme tjg_iOS -configuration release -sdk iphonesimulator -destination 'platform=iOS Simulator,id=6286DFE8-F551-4BBA-AA1B-35D176D3743A' -derivedDataPath /tmp/d36_dd_rel CODE_SIGNING_ALLOWED=NO build`（BUILD SUCCEEDED）
- 登录与点房：经用户批准，使用临时注入脚本 `public/__d36.js` 自动填写测试账号并准备点击加密房 `!LgzqyHum8bLR5ksaGWJDvfMzlxOTTpmOcR2WvhvC1JE`；脚本在取证后删除，不入库。

## 结果：仍为 FAIL（同一 JSC 运行时故障）

应用安装启动后，登录后进入首次 sync（`Connection CONNECTED` → `同步状态: PREPARED` → `同步状态: SYNCING`），在尚未进入加密房前即发生 WebContent 进程崩溃：

- `app-log-excerpt.txt`：
  - `19:41:09.482 [tjg_app_lib] [D-36] iOS WebContent process terminated (count=1), reloading webview=mobile-home`
  - `19:41:12.197 [tjg_app_lib] [D-36] iOS WebContent process terminated (count=2), reloading webview=mobile-home`
- WebContent 崩溃报告（已归档原始 `.ips`）：
  - `com.apple.WebKit.WebContent-2026-12-30-194111.ips`：`EXC_BREAKPOINT` / `SIGKILL`，终止命名空间 `PAC_EXCEPTION`，栈在 `JavaScriptCore` LLInt `callHelper` 解释执行路径。
  - `com.apple.WebKit.WebContent-2026-12-30-194113.ips`：`EXC_BAD_ACCESS` / `SIGBUS`，`KERN_PROTECTION_FAILURE at 0x0000000400020648`，栈顶 `JSC::JSRopeString::resolveToBuffer<unsigned char>` → `consoleProtoFuncDebug`。
  - `com.apple.WebKit.WebContent-2026-12-30-194112.ips`、`...-194112.000.ips`：WebContent 重启阶段再次崩溃，栈在 `dyld_sim` 的 `DyldSharedCache::getUUID`。
- `localstorage-steps.txt`：驱动在登录页填表/提交，随后因 WebContent 被系统终止而重载。

## 判定

- 与上一轮 debug 复验的 JSC 崩溃签名一致（`PAC_EXCEPTION`、`JSRopeString::resolveToBuffer`、`dyld_sim` 重启崩溃），说明切换 release 配置后故障仍存在，进一步指向 iOS 26.3.1 模拟器 JSC 运行时/模拟器环境问题，而非仅 debug 构建或前端开发模式配置。
- 本次崩溃发生在登录后首次 sync，早于点击/进入加密房步骤，故不能单独作为「release 下进入加密房」的完整复现；D-36 仍保持开放 P1。
- 未进行物理 iOS 真机复验（当前无物理设备连接），真机结论待补。
