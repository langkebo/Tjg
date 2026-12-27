# 外链与嵌入 Webview 安全回归测试清单 (P2-SEC-02)

> 关联实现：[useLinkSegments.ts](../../src/composables/common/useLinkSegments.ts)、[ExternalUrl.ts](../../src/utils/ExternalUrl.ts)、[external_url_command.rs](../../src-tauri/src/command/external_url_command.rs)  
> 状态: **已落地为可执行回归清单（2026-12-27）**：每条检查项均映射到仓库内现有测试文件/守护脚本，不再保留"建议脚本"草案。

## 1. 运行方式

```bash
# 一次跑完清单中与前端逻辑相关的用例
pnpm vitest run \
  src/composables/__tests__/useLinkSegments.test.ts \
  src/utils/__tests__/safeHtml.test.ts \
  src/utils/__tests__/messageHtmlExport.test.ts \
  src/utils/__tests__/Logger.test.ts \
  src/utils/__tests__/ErrorTracker.test.ts \
  src/utils/__tests__/PerformanceReporter.test.ts \
  src/services/matrix/__tests__/tokenStorageBoundary.test.ts \
  src/__tests__/buildSecretScan.test.ts \
  tests/lint/v-html-guard.test.ts \
  tests/lint/pinia-persist-secrets.test.ts \
  tests/lint/check-repo-secrets.test.ts \
  tests/lint/check-sdk-boundary.test.ts \
  tests/lint/check-no-raw-fetch.test.ts \
  tests/lint/check-worker-client-boundary.test.ts \
  tests/lint/check-http-capability-allowlist.test.ts \
  tests/lint/check-tauri-permission-usage.test.ts \
  tests/lint/check-tauri-plugin-parity.test.ts \
  tests/lint/validate-env-hardening.test.ts

# Rust 侧外链协议白名单单测
cargo test --manifest-path src-tauri/Cargo.toml external_url_command

# 仓库级守护（CI / 本地按需）
pnpm check:v-html
pnpm audit:repo-secrets
pnpm audit:build-secrets
pnpm check:http-allowlist
pnpm check:tauri-permissions
pnpm check:tauri-plugin-parity
```

## 2. 可执行检查清单

### 2.1 外链协议白名单

实现：`normalizeExternalUrl` / `openExternalUrl`（`src/composables/common/useLinkSegments.ts`）→ `openExternalUrl`（`src/utils/ExternalUrl.ts`）→ Tauri 命令 `open_external_url`。  
约定：前端只放行 `http(s)://` 与 `mailto:`；裸域名补 `https://`；其余带 scheme 的输入一律返回空串并拒绝打开；Rust 侧再做一次白名单校验（双端一致，防绕过前端）。

| 编号 | 检查项 | 预期 | 自动化用例 | 测试文件 |
| :--- | :--- | :--- | :--- | :--- |
| W-01 | `http://` / `https://` 链接 | 原样保留并放行 | `preserves http URLs` / `preserves https URLs`、`opens allowed URLs through the Tauri command` | `src/composables/__tests__/useLinkSegments.test.ts` |
| W-02 | `mailto:` 链接 | 原样保留并放行 | `preserves mailto URLs` | `src/composables/__tests__/useLinkSegments.test.ts` |
| W-03 | 裸域名（无 scheme） | 补 `https://` 前缀后放行 | `adds https to bare domains`、`normalizes bare domains before opening` | `src/composables/__tests__/useLinkSegments.test.ts` |
| W-04 | 危险/未知协议（`javascript:`、`file:`、`data:`、`tauri:`、`shell:`、`php:` 等） | `normalizeExternalUrl` 返回空串，`openExternalUrl` 返回 `false` 且不调用 Tauri 命令 | `rejects unsupported protocols`、`does not open rejected protocols` | `src/composables/__tests__/useLinkSegments.test.ts` |
| W-05 | 空白/空输入 | 返回空串，不抛错 | `returns empty for empty input` / `returns empty for whitespace` / `handles null/undefined safely` | `src/composables/__tests__/useLinkSegments.test.ts` |
| W-06 | 非 Tauri 运行时 | 仅在协议放行后回退 `window.open` | `falls back to window.open outside the Tauri runtime` | `src/composables/__tests__/useLinkSegments.test.ts` |
| W-07 | Tauri 命令失败 | 返回 `false`，不抛未捕获异常 | `returns false when the Tauri command rejects` | `src/composables/__tests__/useLinkSegments.test.ts` |
| W-08 | Rust 侧 `scheme_of`：大小写不敏感识别与畸形 scheme 拒绝 | 大写 scheme 可识别；无 `:`/空 scheme 返回 `None` 并拒绝 | `extracts_lowercase_capable_scheme`、`rejects_malformed_scheme` | `src-tauri/src/command/external_url_command.rs`（内嵌 `#[cfg(test)]`） |
| W-09 | 文本中的链接识别 | 仅抽取 `http(s)://` 片段；纯文本/空串不产生链接片段 | `extractLinkSegments` 各用例 | `src/composables/__tests__/useLinkSegments.test.ts` |

### 2.2 HTML 渲染与注入面

| 编号 | 检查项 | 预期 | 自动化用例 / 判据 | 测试文件 |
| :--- | :--- | :--- | :--- | :--- |
| W-10 | Vue 模板禁止裸 `v-html` | 仅白名单文件允许；注释/脚本字符串里的 `v-html` 字样不误报 | `check-v-html: comment awareness` 等用例；守护命令 `pnpm check:v-html`（`scripts/check-v-html.mjs`） | `tests/lint/v-html-guard.test.ts` |
| W-11 | 消息 HTML 清洗白名单主线程/worker 等价 | 明确白名单；剥离禁止标签与事件属性；锚点补 `target/rel` 且幂等；`data-mx-color` 转安全内联样式 | `installSafeHtmlHooks` / `default config hardening` 各用例 | `src/utils/__tests__/safeHtml.test.ts` |
| W-12 | 消息导出 HTML 转义 | 正文/发件人/房间名均转义；脚本与标签不生成可执行节点；不引用外部资源 | `buildMessageHtml` / `escapeHtml` 各用例 | `src/utils/__tests__/messageHtmlExport.test.ts` |

### 2.3 本地凭证与持久化

| 编号 | 检查项 | 预期 | 自动化用例 / 判据 | 测试文件 |
| :--- | :--- | :--- | :--- | :--- |
| W-13 | 生产构建 token 存储 fail-closed | 生产只走 Rust IPC 加密链路；浏览器 localStorage 回退仅在 dev/test 生效，生产命中必须抛 `TokenStorageUnavailableError`，不静默写入 | `TokenStorageBackend：生产构建拒绝 localStorage 回退` 分组各用例 | `src/services/matrix/__tests__/tokenStorageBoundary.test.ts` |
| W-14 | 设备 ID 持久化边界 | 只持久化非敏感 deviceId；localStorage 异常静默降级 | `deviceId 本地持久化（仅非敏感 deviceId）` 分组各用例 | `src/services/matrix/__tests__/tokenStorageBoundary.test.ts` |
| W-15 | Pinia persist 敏感字段守护 | 任何 `persist` store 不得持久化 token/password/proof 等敏感字段；解析失败 fail-closed；`accessToken` 已移出 matrix store 持久化 | `src/stores/** 下任何 persist store 都不得持久化敏感字段` 等用例；守护命令 | `tests/lint/pinia-persist-secrets.test.ts` |

### 2.4 日志、错误追踪与性能上报脱敏

| 编号 | 检查项 | 预期 | 自动化用例 | 测试文件 |
| :--- | :--- | :--- | :--- | :--- |
| W-16 | Logger 文本脱敏 | `access_token`、`syt_`、`Bearer`、proof/signature/verification/mfa/otp/captcha 值均替换为 `[REDACTED]`；短 token 不误伤 | `sanitize` 分组各用例 | `src/utils/__tests__/Logger.test.ts` |
| W-17 | Logger 对象脱敏 | 敏感键（含 `proof/signature/nonce/otp/mfa/captcha/credential`）整值脱敏；Error 展开保留 message/cause 且仍走脱敏 | `redacts sensitive keys`、`参数格式化` 分组各用例 | `src/utils/__tests__/Logger.test.ts` |
| W-18 | 控制台与 Tauri 日志两条路径同源脱敏 | 字符串消息、字符串参数、对象参数输出均不含敏感值；超长输入截断 | `console 路径脱敏（writeConsole 与 formatMessage 共用规则）`、截断分组 | `src/utils/__tests__/Logger.test.ts` |
| W-19 | ErrorTracker 入库与日志脱敏 | message/stack/context 入内存前与 `logger.error` 前均脱敏；`token`/`proof` 键为 `[REDACTED]` | `错误脱敏（入内存与 logger.error 前）` 分组 | `src/utils/__tests__/ErrorTracker.test.ts` |
| W-20 | PerformanceReporter 上报载荷脱敏 | 仅白名单字段进入 labels；剥离 URL query/hash 与 `Authorization`；prometheus 载荷不含敏感值 | `上报载荷脱敏` 分组 | `src/utils/__tests__/PerformanceReporter.test.ts` |

### 2.5 仓库、构建产物与 Tauri 边界

| 编号 | 检查项 | 预期 | 自动化用例 / 判据 | 测试文件 |
| :--- | :--- | :--- | :--- | :--- |
| W-21 | 仓库 secrets hygiene | PEM/JWK 私钥、证书/keystore、非 example `.env*` 命中即失败；命中输出只列文件路径不泄露内容；allowlist 账实相符 | `check-repo-secrets` 各分组；守护命令 `pnpm audit:repo-secrets` | `tests/lint/check-repo-secrets.test.ts` |
| W-22 | 构建产物密钥扫描 | 构建产物命中后端密钥模式、硬编码口令、EC/RSA 私钥/JWK 私钥字段；公共配置不误报；缺失 dist 报错 | `buildSecretScan` 各用例；守护命令 `pnpm audit:build-secrets` | `src/__tests__/buildSecretScan.test.ts` |
| W-23 | 服务层 SDK 边界 | 组件/store 不得直接 import `matrix-js-sdk`；违反即按基线判回归 | `check-sdk-boundary` 各分组；守护命令 `pnpm check:sdk-boundary` | `tests/lint/check-sdk-boundary.test.ts` |
| W-24 | 禁止裸 fetch/XHR | 组件/store/服务中的 `fetch(` 与裸 `XMLHttpRequest` 均在白名单内；白名单账实相符 | `check-no-raw-fetch` 各分组；守护命令 `pnpm quality:no-raw-fetch` | `tests/lint/check-no-raw-fetch.test.ts` |
| W-25 | Worker 边界 | `src/workers/**` 不静态/动态 import SDK、不持有 client 状态 | `check-worker-client-boundary` 各分组；守护命令 `pnpm check:worker-client-boundary` | `tests/lint/check-worker-client-boundary.test.ts` |
| W-26 | HTTP capability allowlist 与 CSP | 非 loopback homeserver 必须在允许清单内；桌面 CSP `frame-src` 必须为 `'none'`；禁开危险 HTTP feature；桌面 CSP 不得硬编码 `.test` host | `evaluateHttpCapabilityAllowlist` / `evaluateHttpTransportHardening` / `evaluateDesktopCspConsistency` 分组；守护命令 `pnpm check:http-allowlist` | `tests/lint/check-http-capability-allowlist.test.ts` |
| W-27 | Tauri 权限最小化 | 用到的权限必须已在 capability 授权；每条规则附可复现理由；移动端仅授予头像选择所需 dialog 权限 | `check-tauri-permission-usage` 各分组；守护命令 `pnpm check:tauri-permissions` | `tests/lint/check-tauri-permission-usage.test.ts` |
| W-28 | Tauri 插件版本一致性 | Cargo.lock 与 package.json 的 core + 插件 major.minor 一致（防止 JS/Rust 版本漂移绕过权限模型） | `check-tauri-plugin-parity` 各分组；守护命令 `pnpm check:tauri-plugin-parity` | `tests/lint/check-tauri-plugin-parity.test.ts` |
| W-29 | 环境档位与入口校验 | `staging`/`prod` 拒绝 `http://`；`prod` 强制 `VITE_CLIENT_PROOF_MODE=enforce` 与 SDK `next`；`staging` 必填 SDK commit | `validateEnv env tiers hardening` 分组；守护命令 `pnpm verify:env` | `tests/lint/validate-env-hardening.test.ts` |

### 2.6 嵌入 Webview / iframe 隔离（当前不适用）

仓库当前**没有**内嵌 `iframe` / `<webview>` 预览能力：`src/` 下无 `<iframe` / `<webview>` 标签，桌面 CSP `frame-src` 固定为 `'none'`（由 W-26 的 `evaluateDesktopCspConsistency` 守护；移动端 CSP 由 `check-http-capability-allowlist` 按平台校验）。

| 编号 | 检查项 | 当前结论 | 校验方式 |
| :--- | :--- | :--- | :--- |
| W-30 | 是否引入内嵌 Webview 标签 | 不适用（0 处） | 检索 `src/**` 的 `<iframe` / `<webview`；CSP `frame-src 'none'` 由 `tests/lint/check-http-capability-allowlist.test.ts` 守护 |
| W-31 | 若未来引入：Context Isolation / IPC Bridge / Sandbox | 待实现时补测试 | 新功能必须同时新增：隔离断言（Webview 内无法访问 `window.__TAURI__` 与 `invoke` 敏感命令）+ 该能力对应的 capability/CSP 条目与用例 |

## 3. 维护约束

- 新增外链协议放行规则时，必须同步 `src/utils/ExternalUrl.ts`、`src/composables/common/useLinkSegments.ts` 与 Rust `src-tauri/src/command/external_url_command.rs` 三处，并补 W-01~W-08 对应用例。
- 新增 `v-html` 白名单文件需说明理由；否则 `pnpm check:v-html` 失败。
- 新增 Tauri 命令/IPC 时同步更新能力清单与 W-27/W-26 判据，不新增"组件直连 SDK / 裸 fetch"绕过路径（R1）。
- 敏感字段词表（Logger/ErrorTracker/PerformanceReporter/pinia persist）新增时，在对应测试文件补一条负例，禁止只改实现不补测。
