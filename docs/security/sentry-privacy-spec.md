# 运行时错误 / 性能上报隐私脱敏规范 (P2-SEC-03)

> 版本: v2.0.0（2026-12-27 按实际实现收口）  
> 状态: **已落地（本地脱敏链路；无远程 Sentry 依赖）**

## 1. 现状结论

- 仓库**不依赖** `@sentry/*`，源码中不存在 `Sentry.init` / `beforeSend` 等远程 SDK 代码；当前错误与性能洞察完全由本地模块承担。
- 已落地的三个脱敏边界（Task 5）：
  - `src/utils/Logger.ts`：`sanitizeText` / `redactObject` 统一文本与对象脱敏，Tauri 日志插件链路（`formatMessage`）与浏览器控制台链路（`writeConsole`）共用同一套规则。
  - `src/utils/ErrorTracker.ts`：错误进入内存表与 `logger.error` 之前，对 `message` / `stack` / `context` 统一脱敏，fingerprint 基于脱敏后的内容计算。
  - `src/utils/PerformanceReporter.ts`：`sanitizeReportPayload` 只保留白名单 label 字段，剥离 URL query/hash 与 `Authorization`；`PerformanceReporter` 仅在配置了 endpoint 时才上报 Prometheus 文本。
- `VITE_TELEMETRY_DSN` / `VITE_TELEMETRY_SAMPLE_RATE` 仅在 `build/validateEnv.mjs` 做构建期校验（`staging` 建议、`prod` 必填 DSN；采样率限制在 `[0, 1]`），**运行时暂无消费方**，不代表已接入远程 Sentry。

## 2. 隐私边界（实现事实）

| 数据通路 | 采集内容 | 明确不采集 / 已脱敏 | 存储与传输边界 |
| :--- | :--- | :--- | :--- |
| Logger（Tauri 日志插件） | 级别、context、脱敏后的 message 与结构参数 | `access_token`/`refresh_token`、`syt_`/JWT 类 token、`Bearer`、proof/signature/verification/nonce/mfa/otp/captcha/credential 等敏感键与值统一替换为 `[REDACTED]` | 经 `@tauri-apps/plugin-log` 写本机日志；超长消息/参数截断（`MAX_MESSAGE_CHARS` / `MAX_FORMATTED_CHARS` / `MAX_ARG_CHARS`） |
| Logger（控制台） | 同源脱敏后的消息与参数 | 与插件链路共用 `sanitizeText` / `redactObject`；错误对象展开保留 message/stack/statusCode/cause 但同样脱敏 | 仅本机控制台；单值截断到 `CONSOLE_MAX_CHARS` |
| ErrorTracker | 脱敏后的 message、stack 前几行、context、fingerprint、次数与时间 | 原始 token / proof / 密码等不进入内存表，也不进入 `logger.error` | 仅进程内 `Map`，**不持久化、不上传远程**；去重窗口与清理由 `ErrorTracker` 自身管理 |
| PerformanceReporter | Web Vitals、longtask、页面渲染、SDK 请求统计等数值指标；label 仅白名单字段（`app/version/rating/page/route/threshold_ms/manager/kind/source/platform/tab/theme/window`） | 非白名单 label 丢弃；敏感键名直接跳过；URL 仅保留路径（剥离 `?query` 与 `#hash`）；`Authorization` 值替换为 `[REDACTED]` | 仅当配置 endpoint（`VITE_PROMETHEUS_ENDPOINT` 或显式 `initialize`）才 `sendBeacon` / `HttpClient.post` 上报 Prometheus 文本；未配置时禁用并告警 |
| 诊断导出（`dumpDiagnostics`） | 扩展健康、错误计数汇总、连接状态、homeserver URL、crypto 状态 | 不含 token / proof / 聊天正文 / 用户 PII | 仅本地生成文本供用户复制，不自动上传 |
| telemetry 事件总线（`src/utils/telemetry.ts`） | error / health 事件分发到 ErrorTracker / Logger | 不走独立远程通道；进入 ErrorTracker 后按上表脱敏 | 无独立存储 |
| 远程 Sentry | 无 | 当前无任何远程 Sentry 上报 | 无依赖、无 DSN 消费方 |

## 3. 脱敏规则

### 3.1 核心凭证（Identity & Auth）

- **Token**：`access_token` / `refresh_token` / `syt_` / JWT 形态值、`Bearer <token>` 均替换为 `[REDACTED]`（Logger、ErrorTracker、`sanitizeReportPayload`）。
- **密钥 / 证明**：`proof`、`signature`、`nonce`、`secret`、`credential` 等键整值脱敏；绩效 labels 中若命中敏感键名直接丢弃。
- **密码 / 验证码**：`password`、`pwd`、`otp`、`mfa`、`captcha` 及常见变体均在 Logger `SENSITIVE_KEYS` 与测试用例覆盖范围内；`staging` / `prod` 环境 token 只走 Rust IPC，不落明文 localStorage（见 `docs/security/webview-security-tests.md` W-13）。

### 3.2 用户隐私（PII）

- **聊天内容**：错误、性能、日志链路均不上报消息正文、附件内容或 `m.room.message` 事件体。
- **个人信息**：不采集手机号、邮箱、真实姓名；性能 label 白名单不包含用户标识字段。
- **设备指纹**：不随错误/性能上报携带设备指纹；deviceId 仅用于本地凭证绑定（只存非敏感 deviceId）。

### 3.3 网络请求（URL / Headers）

- **URL**：`PerformanceReporter.sanitizeReportPayload` 剥离 query 与 hash；Logger 文本脱敏不保留带 token 的查询串（token 值被替换）。
- **Headers**：不记录/不上报 `Authorization`、`Cookie`；`stripAuthorization` 对上报表述做二次兜底。
- **Body**：日志与错误上下文只允许结构化摘要，禁止记录请求体/响应体原文；`ErrorTracker` 对异常上下文统一 `redactObject`。

## 4. 若未来接入远程 Sentry（约束性要求，尚未实施）

引入任何远程错误/性能 SDK 前，必须先满足并补充测试：

1. 客户端完成脱敏：`beforeSend` 必须复用 `Logger.redactObject` / `Logger.sanitizeText`；`beforeBreadcrumb` 必须移除 `Authorization` / `Cookie` 与 URL query/hash，且禁止携带请求/响应 body。
2. 最小化上报：仅上报堆栈与必要上下文（平台、版本、脱敏后的路由），禁止上报原始 `event`、聊天内容与用户 PII；DSN 使用构建期公开变量 `VITE_TELEMETRY_DSN`，不得写入仓库。
3. 新增网关测试：以 `docs/security/webview-security-tests.md` W-16~W-20 为基线，补 `beforeSend` / `beforeBreadcrumb` 脱敏用例，并同步更新本规范的状态与隐私边界表。
4. 未经脱敏验证的 `Sentry.init` 禁止合入；`staging` 先以采样关闭/旁路方式验证，再在 `prod` 启用。

## 5. 验证与维护

对应自动化用例（`pnpm vitest run`）：

| 脱敏边界 | 测试文件 | 关键分组 / 用例 |
| :--- | :--- | :--- |
| Logger 文本 / 对象 / 控制台双路径 | `src/utils/__tests__/Logger.test.ts` | `sanitize`、`console 路径脱敏（writeConsole 与 formatMessage 共用规则）`、`参数格式化（错误对象不得退化成 {}）`、`长字符串与对象截断（避免 iOS JSC rope 崩溃）` |
| ErrorTracker 入库 / 日志脱敏 | `src/utils/__tests__/ErrorTracker.test.ts` | `错误脱敏（入内存与 logger.error 前）` |
| PerformanceReporter 上报脱敏 | `src/utils/__tests__/PerformanceReporter.test.ts` | `上报载荷脱敏` |
| 诊断导出不含敏感值 | `src/utils/__tests__/dumpDiagnostics.test.ts` | `dumpDiagnostics (O4)` |
| telemetry 总线不绕过 ErrorTracker | `src/utils/__tests__/telemetry.test.ts` | `telemetry 事件总线 (O2)` |
| 远程 Sentry 依赖检查 | `package.json`（无 `@sentry/*`） | `pnpm check:dependency-audit`（随 `check:release` 运行） |

维护规则：

- 新增敏感字段词表时，必须同时修改实现（`Logger.SENSITIVE_KEYS` / `SENSITIVE_REPORT_KEY_PATTERN` 等）与上述测试负例，禁止只改实现不补测。
- `staging` / `prod` 启用远程上报前，本规范的「状态」与「隐私边界」必须回写为真实实现，并附实际网络抓包或脱敏用例证据。
