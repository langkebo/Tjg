# 前端项目优化方案：后端无缝对接与防泄露加固

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 以「后端交付清单 → 前端可验证动作」为主线，补齐前端在环境入口、能力/流程动态声明、错误码契约、Client-Proof 联调上的对接缺口，并封堵日志、本地存储、构建产物、发布流水线四条泄露路径。

**Architecture:** 对接侧坚持服务层消费既有 SDK/服务能力（R1），不新增裸 fetch 与平行协议实现：环境档位在构建期 `build/validateEnv.mjs` 与运行期 `backend/config.ts`、`discovery.ts` 同源校验；能力与登录/注册流程经 `MatrixCapabilityService`、`MatrixAuthService` 统一读取并在 store 暴露状态；错误码收敛为单一映射表；Client-Proof 保持 Rust 侧生成与签名、前端只注入头并做单次重放重试。安全侧按「输入输出边界」处理：Logger/ErrorTracker/PerformanceReporter 全链路脱敏，生产禁止明文 token 回退，发布流水线补 environment 保护与凭据缺失门禁，仓库补 secret hygiene 扫描。

**Tech Stack:** Vue 3 + TypeScript、Vite 7、Pinia、matrix-js-sdk（vendored）、Rust / Tauri v2、GitHub Actions。

## Global Constraints

- 严格遵守 R1：能力优先经 `matrix-js-sdk`（含 vendored fork）与 `src/services/matrix/**` 服务层；禁止组件/store 直接 fetch Matrix 端点或新增平行客户端；不修改 `vendor/matrix-js-sdk.tgz`。
- 严格遵守 R2：`src/mobile/**` 与 `#/` 覆盖代码不得新增任何 admin / AI 引用、路由、菜单入口。
- 禁止硬编码颜色、禁止新增 `isMobile()` 内联分支；移动端优先补 `src/mobile/` 独立实现。
- 不修改 `.rules`；不提交任何真实凭据、证书、keystore、`.env.local`。
- 所有新增/修改代码通过现有门禁（见文末「验收门禁」）；提交信息遵循 Conventional Commits 且不含 emoji。
- 本次交付物仅为方案文档；执行时按任务顺序独立提交，每个任务自带测试闭环。

---

## 一、现状基线与缺口（证据）

| 维度 | 现状 | 缺口 |
| :--- | :--- | :--- |
| 环境档位 | `build/validateEnv.mjs:16` 仅 `dev-local/dev-shared/qa/preprod/prod`；`config.ts` 支持运行时 localStorage 覆盖 homeserver；`.env.example:20` 默认 `VITE_CLIENT_PROOF_MODE=off` | 无 `staging` 档；生产未强制 `enforce`；运行时地址覆盖未限制在非生产；`.well-known` 返回地址未做 https/同源校验 |
| 能力声明 | `/capabilities` 经 SDK `getCapabilitySnapshot()` 写入 `useCapabilityStore`（`MatrixCapabilityService.ts:52-125`）；失败时以空对象置 `isLoaded=true`；能力位映射本地硬编码（`serverCapabilities.ts`） | 失败不可区分、无 TTL/重试；`/login` flows 与 `/register/flows` 仅在 `MatrixAuthService.ts:191-301`、`useSessionActions.ts:88-93` 暴露，无页面消费 |
| 错误码 | `matrixErrorTranslator.ts`（deprecated）与 `errors.ts` + `errorCodeMaps.ts` 双轨并存 | 旧接口仍在兜底链；后端 Client-Proof/ORIGIN/INSTALLATION 错误码未成表；存在按 message 文本判断原因码的路径 |
| Client-Proof | `clientAuthProof.ts`、`runtimeFetch.ts:609-705` 已注入头并单次重试；Rust 侧生成 nonce/签名、JS 不接触私钥 | 缺与后端契约的固定向量测试与集成冒烟断言；audit 模式缺可观测计数；生产强制策略未在构建期锁定 |
| 日志脱敏 | `Logger.ts:189-287` 对文本/对象脱敏，仅 Tauri 插件链路走 `formatMessage`；`writeConsole`（289-343）只截断不脱敏 | 脱敏键缺 `proof/signature/otp/mfa_code/captcha`；控制台路径泄露原文；`ErrorTracker.ts` 原文入库；`PerformanceReporter.ts:429-436` 未脱敏 |
| 本地存储 | token 经 IPC 由 Rust 加密入库/入钥匙串；浏览器回退写 `localStorage['tjg.matrix.accessToken']`；`deviceIdPersistence.ts` 存 deviceId | 生产构建未禁止明文 localStorage 回退；persist store 无敏感字段守护测试 |
| 发布与仓库 | `release.yml` 无 `environment:`；macOS/Windows/Android 签名缺失有门禁，`ENV_LOCAL_CONTENT`、`UPDATER_TAURI_KEY`、`YOUDAO_*`、`TENCENT_*` 无缺失校验；`.gitignore:62-66` 仅 4 条环境文件，无证书/keystore 规则 | 需补 environment 审批、全量凭据缺失门禁、action SHA 固定、仓库 secret hygiene 扫描；`scripts/verify-logger.mjs` 为失效副本 |
| 安全测试/文档 | `docs/security/*.md` 为草案；有 `Logger.test.ts`、`RegistrationTokensService.redaction.test.ts` 等 | 缺控制台路径与 ErrorTracker/PerformanceReporter 脱敏测试；webview 安全清单未落地为用例 |

## 二、后端交付清单 ↔ 前端动作映射

| 后端需提供 | 前端落地动作 | 对应任务 |
| :--- | :--- | :--- |
| 独立 staging 实例、测试账号、可重置测试数据 | 新增 `staging` 档与构建校验；集成冒烟只允许指向非生产地址 | Task 1、Task 8 |
| 稳定的 homeserver/discovery URL 与 `.well-known` 响应 | 发现结果校验 https/同源，生产禁用运行时覆盖 | Task 1 |
| `/capabilities`、`/login`、`/register/flows` 响应样例与能力变更说明 | 动态消费 flows 与能力状态，去硬编码、失败可重试 | Task 2 |
| 完整 errcode 表（含 Client-Proof、ORIGIN、INSTALLATION、限流/配额） | 单一映射表 + fixture 驱动测试，禁止 message 文本匹配 | Task 3 |
| Client-Proof 服务端 enforce 灰度计划、nonce TTL/时钟偏移、错误码语义 | 固定向量契约测试、audit 可观测计数、冒烟断言 | Task 4 |
| 正式签名凭据注入（仓库不存证书） | CI environment 保护、全量凭据缺失门禁、仓库防泄露扫描 | Task 7 |
| 日志/诊断字段规范（不得采集敏感字段） | Logger/ErrorTracker/PerformanceReporter 脱敏与测试 | Task 5 |
| 安全边界说明（私钥/密钥永不下发客户端） | 生产禁止明文 token 回退、persist store 敏感字段守护 | Task 6 |

## 三、安全防泄露基线矩阵

| 泄露路径 | 现状结论 | 加固目标 | 任务 |
| :--- | :--- | :--- | :--- |
| 日志/控制台 | Tauri 插件链路已脱敏；控制台原文输出；proof/signature/OTP 未覆盖 | 两条输出同源脱敏，新增敏感键/规则，缺省拒绝打印 | Task 5 |
| 崩溃与性能上报 | `ErrorTracker` 存原文；`PerformanceReporter` 未脱敏 | 上报前同样本脱敏，剥离 URL query/hash | Task 5 |
| 本地存储 | token 默认经 Rust 加密；浏览器回退明文 localStorage | 生产 fail-closed，仅 dev/test 允许回退 | Task 6 |
| 构建产物 | `audit:build-secrets` 已扫 dist，规则未含 JWK 私钥段 | 扩展规则并纳入 release 与 quality gate | Task 7 |
| 仓库与发布 | `.gitignore` 缺证书/keystore；release 无 environment；部分 secrets 未门禁 | 忽略规则 + `audit:repo-secrets` + environment + 缺失即失败 | Task 7 |
| 协议重放/劫持 | nonce 由 Rust 生成、单次重试；发现地址未校验 | 发现地址强校验 + 冒烟覆盖重放场景 | Task 1、Task 4 |

## 四、任务分解

### Task 1: 环境档位与后端入口收敛（P0）

**Files:**
- Modify: `build/validateEnv.mjs:16-111`
- Modify: `build/validateEnv.ts`（如类型联合需要同步）
- Modify: `.env.example:1-27`
- Modify: `src/services/backend/config.ts:124-234`
- Modify: `src/services/backend/discovery.ts:163-222`
- Test: `tests/lint/validate-env-hardening.test.ts`
- Test: `src/services/backend/__tests__/discovery.test.ts`（若不存在则新建）

**Interfaces:**
- Produces: `HulaEnv` 增加 `'staging'`；`validateEnv(bag)` 在 `VITE_HULA_ENV=prod` 时要求 `VITE_CLIENT_PROOF_MODE=enforce`、要求 `VITE_MATRIX_SDK_MODE=next`、拒绝非 https homeserver；`discovery` 导出 `isAllowedDiscoveredHomeserver(url, env)`。
- Produces: 运行时覆盖开关 `resolveHomeserverOverride()`，生产档返回 `null` 并 warn 一次。

- [ ] 先补失败测试：`validateEnv` 表驱动覆盖 6 个档位、prod+off 报错、staging 中 http 被拒、`.well-known` 返回 http/localhost 被拒。
- [ ] `validateEnv.mjs` 增加 `staging` 到 `ALL_ENVS` 与 `strictEnvs`；prod 增加 `VITE_CLIENT_PROOF_MODE` 必须为 `enforce` 的 error；未知 `VITE_HULA_ENV` 保持报错。
- [ ] `.env.example` 补齐 `staging` 说明与 prod 的 `VITE_CLIENT_PROOF_MODE=enforce` 示例注释；不得写入真实地址。
- [ ] `config.ts` 将 localStorage 覆盖限制为非 prod，prod 忽略并告警；`discovery.ts` 校验发现结果必须 https 且非 localhost，拒绝时回退 `fallback/derived_server_name` 并记录脱敏日志。
- [ ] 运行 `pnpm vitest run tests/lint/validate-env-hardening.test.ts src/services/backend/__tests__/discovery.test.ts` 与 `pnpm verify:env` 通过。

### Task 2: 能力与认证流程动态化（P0）

**Files:**
- Modify: `src/services/matrix/MatrixCapabilityService.ts:52-345`
- Modify: `src/services/matrix/serverCapabilities.ts:12-49`
- Modify: `src/stores/domains/chat/capability.ts:10-26`
- Modify: `src/services/matrix/auth/MatrixAuthService.ts:191-301`
- Create: `src/composables/user/useAuthFlows.ts`
- Modify: 登录/注册页面（消费 flows 的桌面与移动端入口）
- Test: `src/services/matrix/__tests__/MatrixCapabilityService.contract.test.ts`（新增或扩充）
- Test: `src/services/matrix/auth/__tests__/auth.contract.test.ts`

**Interfaces:**
- Consumes: SDK `getServerCapabilitiesManager().getCapabilitySnapshot()`、`MatrixAuthService` 既有 `/login`、`/register` 请求封装。
- Produces: `useCapabilityStore` 增加 `status: 'idle'|'loading'|'ready'|'error'|'stale'`、`lastLoadedAt: number | null`、`refresh(force?: boolean)`；失败时 `status='error'` 而非空快照 `ready`。
- Produces: `MatrixAuthService.getLoginFlowTypes(): Promise<string[]>`、`getRegistrationFlows(): Promise<RegistrationFlow[]>`；`useAuthFlows()` 返回 `{ loginFlowTypes, registrationFlows, loading, error, reload }`，按服务端声明渲染，未知 flow 隐藏并保留密码兜底。

- [ ] 先写失败契约测试：固定 `/capabilities`、`/login`、`/register/flows` 响应 fixture，断言 store 状态机、失败不伪装 ready、TTL 过期后 `status='stale'`、flows 透传不硬编码。
- [ ] `MatrixCapabilityService` 增加 TTL（默认 5 分钟，可由 `VITE_CAPABILITY_TTL_MS` 覆盖并在 `validateEnv` 校验范围）与失败态；保留 SingleFlight。
- [ ] `serverCapabilities.ts` 仅保留展示用 i18n 映射，能力判断以服务端快照键为准；同步更新 `check-capabilities-sync.mjs` 的期望。
- [ ] `MatrixAuthService` 暴露类型化 flows；新增 `useAuthFlows` 并在桌面/移动登录注册页按服务端 flows 渲染；移动端不得引入 admin/AI。
- [ ] 运行定向 vitest、`pnpm check:capabilities-sync`、`pnpm vue-tsc --noEmit` 通过。

### Task 3: 错误码契约单一映射（P0）

**Files:**
- Modify: `src/common/matrixErrorTranslator.ts:18-146, 175-307`
- Modify: `src/common/errorCodeMaps.ts:15-102`
- Modify: `src/common/errors.ts:117-297`
- Create: `tests/fixtures/backend-matrix-errors.json`（以后端交付的 errcode 清单为准）
- Test: `src/common/__tests__/error-mapping.contract.test.ts`

**Interfaces:**
- Produces: 单一入口 `toAppError(error: unknown): AppError`；`AppError` 保留 `errcode`、`httpStatus`、`category`、`i18nKey`、`retryable` 字段，移除所有基于 `message.includes(...)` 的原因判定。
- Produces: `tests/fixtures/backend-matrix-errors.json` 列出 errcode、HTTP 状态、前端 category 与 i18n key；测试断言每个 errcode 均有明确映射或显式 `unknown` 分类。

- [ ] 先写失败测试：遍历 fixture 断言映射结果；针对 `M_CLIENT_PROOF_REQUIRED/INVALID/REPLAY`、ORIGIN、INSTALLATION、`M_UNKNOWN`、429、5xx 断言 category/retryable/i18nKey；断言未知 errcode 落到 `error.matrix.unknown` 且保留原始 errcode。
- [ ] 扩展 `errorCodeMaps.ts` 映射表；`matrixErrorTranslator.ts` 旧导出改为委托或移除（按引用清点结果决定，禁止保留双轨实现）；调用点统一迁移到 `toAppError`。
- [ ] 检索并替换全部按 message 文本匹配错误/原因码的逻辑为 errcode/结构化字段判断，至少覆盖：`src/services/matrix/messaging/MatrixEmojiService.ts:107`、`src/services/matrix/messaging/MatrixDelayedEventsService.ts:49`、`src/services/matrix/messaging/messageSendRetry.ts:14`。
- [ ] 在 `scripts/check-matrix-error-codes` 类守护脚本中校验源码不再出现 `message.includes` 判断 Matrix errcode（如新建脚本则注册到 `package.json` 与 `check:release`）。
- [ ] 运行 `pnpm vitest run src/common/__tests__/error-mapping.contract.test.ts`、`pnpm vue-tsc --noEmit` 通过。

### Task 4: Client-Proof 契约测试与可观测（P0）

**Files:**
- Modify: `src/services/matrix/network/clientAuthProof.ts:64-368`
- Modify: `src/services/matrix/network/runtimeFetch.ts:609-705`
- Modify: `src/bootstrap/clientProofGate.ts:50-76`
- Modify: `scripts/integration/contract-smoke.mjs`
- Test: `src/services/matrix/network/__tests__/clientAuthProof.contract.test.ts`（新增或扩充）

**Interfaces:**
- Consumes: Rust IPC `get_client_device_identity`、`sign_client_proof`；后端 TJG-Client-Proof v1 头集合与错误码。
- Produces: 固定契约向量测试（canonical JWK 字符串、`key_id`、头名与顺序、proof 为固定 64 字节 r||s 的 base64url）；`audit` 模式计数器 `{ injected, failed, replayRetried, blocked }` 暴露给现有诊断面板；集成冒烟参数新增 `--proof-mode`。

- [ ] 先写失败测试：用与 Rust 单测一致的身份向量断言头名、`X-Tjg-Proof-Version`、canonical JWK、key_id 派生与签名载荷拼接；断言 `M_CLIENT_PROOF_REPLAY` 仅重签重试一次、二次失败透出 `AppError`；断言前端代码不存在私钥字段或读取私钥 IPC。
- [ ] `clientAuthProof.ts` 抽出纯函数便于契约断言，失败日志只记录 errcode/原因枚举，不记录 proof/signature 原文。
- [ ] 诊断计数接入现有 store/面板（只读展示，不持久化敏感值）。
- [ ] `contract-smoke.mjs` 增加 proof 头存在性、重放错误重试、enforce 下缺失证明返回 401 的断言；默认拒绝指向生产域名。
- [ ] 运行定向 vitest、`pnpm test:integration`（需 staging 参数时在结果中注明未跑原因）通过。

### Task 5: 日志、崩溃与性能上报全链路脱敏（P0）

**Files:**
- Modify: `src/utils/Logger.ts:189-343`
- Modify: `src/utils/logArgSerialize.ts:48-75`
- Modify: `src/utils/ErrorTracker.ts:118-199`
- Modify: `src/utils/PerformanceReporter.ts:429-436`
- Delete: `scripts/verify-logger.mjs`（失效副本，断言并入单测）
- Test: `src/utils/__tests__/Logger.test.ts`
- Test: `src/utils/__tests__/ErrorTracker.test.ts`
- Test: `src/utils/__tests__/PerformanceReporter.test.ts`

**Interfaces:**
- Produces: `Logger.sanitizeText(text)` 与 `Logger.redactObject(obj)` 为唯一脱敏实现，`formatMessage` 与 `writeConsole` 共用；`ErrorTracker` 在入内存前调用脱敏；`PerformanceReporter` 上报前经 `sanitizeReportPayload`。

- [ ] 先写失败测试：console 路径输出对象/字符串均不含 `token`、`password`、`proof`、`signature`、`otp`、`mfa_code`、`captcha`；`ErrorTracker` 记录的 message/stack 已脱敏；`PerformanceReporter` 移除 URL query/hash 与 `Authorization`。
- [ ] `Logger.ts` 扩充 `sanitizePatterns`（`x-tjg-proof*`、`proof`、`signature`、`verification_code`、`mfa_code`、`otp`、`captcha`）与 `SENSITIVE_KEYS`（`proof`、`signature`、`nonce`、`otp`、`mfa`、`captcha`、`credential`）；`writeConsole` 先走同一脱敏与对象脱敏再交给 `toConsoleSafeValue`。
- [ ] `ErrorTracker.ts` 入内存与 `logger.error` 前调用脱敏；`PerformanceReporter.ts` 仅上报白名单字段与去参数化 URL。
- [ ] 删除 `scripts/verify-logger.mjs`，同步清理 `package.json` 或文档引用（若存在）。
- [ ] 运行 `pnpm vitest run src/utils/__tests__/Logger.test.ts src/utils/__tests__/ErrorTracker.test.ts src/utils/__tests__/PerformanceReporter.test.ts` 通过。

### Task 6: 本地凭证与私钥边界加固（P1）

**Files:**
- Modify: `src/services/matrix/matrixClientPlatform.ts:20-90`
- Modify: `src/services/matrix/deviceIdPersistence.ts:2-61`
- Test: `tests/lint/pinia-persist-secrets.test.ts`（新增）
- Test: `src/services/matrix/__tests__/tokenStorageBoundary.test.ts`（新增）

**Interfaces:**
- Produces: `TokenStorageBackend` 在生产构建（`import.meta.env.PROD` 且非测试）拒绝 localStorage 回退并抛出带 i18n key 的显式错误，不静默写入；`pinia-persist-secrets` 守护扫描所有 `persist: true` store 的模块，命中 `accessToken`、`refreshToken`、`password`、`proof`、`privateKey`、`secret` 字段即失败。

- [ ] 先写失败测试：模拟 PROD 下浏览器回退路径断言拒绝写入 localStorage；扫描 `src/stores/**` 断言无敏感字段持久化。
- [ ] 收紧 `matrixClientPlatform.ts` 的 token 存储分支：生产仅允许 Rust IPC 加密链路；dev/test 回退保留并明确标注仅限开发。
- [ ] `deviceIdPersistence.ts` 确认仅存非敏感 deviceId，键名与命名空间收敛并补异常兜底测试。
- [ ] 在服务层文档注释中注明 JS 永不接触设备私钥与房间密钥导出边界。
- [ ] 运行新增测试与 `pnpm test:run` 相关子集通过。

### Task 7: 发布流水线与仓库防泄露门禁（P1）

**Files:**
- Modify: `.gitignore:62-66`
- Modify: `.github/workflows/release.yml`
- Modify: `.github/workflows/quality-gate.yml`
- Modify: `build/buildSecretScan.mjs:74-83`
- Modify: `scripts/check-build-secrets.mjs:47-91`
- Create: `scripts/check-repo-secrets.mjs`
- Test: `tests/lint/check-repo-secrets.test.ts`
- Modify: `package.json`（新增 `audit:repo-secrets`，接入 `check:release` 可选）

**Interfaces:**
- Produces: `check-repo-secrets.mjs` 通过 `git ls-files` 扫描：PEM 私钥头、JWK 私钥字段 `"d"`、证书/keystore 扩展（`.p8/.p12/.pfx/.jks/.keystore/.mobileprovision`）、`keystore.properties`、非 example 的 `.env*`；命中即非 0 退出并列出文件路径（不打印内容）。
- Produces: `release.yml` 顶层/发布 job 增加 `environment: release`（需仓库侧配置审批人），发布前统一校验全部必需 secrets 非空（含 `ENV_LOCAL_CONTENT`、`UPDATER_TAURI_KEY`、`YOUDAO_*`、`TENCENT_*`），任一缺失立即失败。

- [ ] 先写失败测试：构造命中 PEM/JWK/证书扩展/`.env.staging` 的 fixture 断言扫描失败，安全文件断言通过。
- [ ] `.gitignore` 补齐 `.env.development`、`.env.staging`、`.env.qa`、`.env.preprod`、`*.p8`、`*.p12`、`*.pfx`、`*.jks`、`*.keystore`、`*.mobileprovision`、`keystore.properties`（保留 `.env.example`、`.env.macos-signing.example` 跟踪）。
- [ ] `buildSecretScan.mjs` 与 `check-build-secrets.mjs` 增加 JWK 私钥段、`EC PRIVATE KEY` 规则与最小单测。
- [ ] `release.yml` 补 `environment: release` 与全量 secrets 缺失检查（用 `test -n` 或 run 内校验，不 echo 值）；`quality-gate.yml` 增加 `pnpm audit:repo-secrets`；第三方 action 版本改为 commit SHA 固定。
- [ ] 运行 `pnpm vitest run tests/lint/check-repo-secrets.test.ts`、`pnpm audit:repo-secrets`、`pnpm audit:build-secrets`、YAML 解析校验通过。

### Task 8: 联调冒烟与安全测试文档收口（P1）

**Files:**
- Modify: `scripts/integration/contract-smoke.mjs`
- Modify: `docs/TJG-联调测试方案-2026-11-18.md`
- Modify: `docs/TJG-前端启动与联调环境指南.md`
- Modify: `docs/security/webview-security-tests.md`
- Modify: `docs/security/sentry-privacy-spec.md`
- Test: `tests/lint/check-repo-secrets.test.ts`、`scripts/contract-codegen-check.mjs` 相关守护

**Interfaces:**
- Consumes: Task 1 的 staging 档位、Task 2 的 flows fixture、Task 3 的错误码 fixture、Task 4 的冒烟参数。
- Produces: `contract-smoke.mjs` 输出结构化报告（环境档位、discovery、capabilities、login/register flows、proof 断言、错误码样本），对生产域名默认拒绝运行。

- [ ] 先扩展 `contract-smoke.mjs` 的检查项与失败信息，确保不打印 token/proof。
- [ ] 更新联调测试方案与环境指南：写清 staging 构建参数、后端交付物对照表（即本文第二节）、Client-Proof enforce 灰度验证步骤、签名凭据注入说明链接。
- [ ] 将 `docs/security/webview-security-tests.md` 转为可执行清单并逐条对应现有测试文件路径；`sentry-privacy-spec.md` 按真实实现（Logger/ErrorTracker/PerformanceReporter 脱敏，无远程 Sentry 依赖）更新状态与隐私边界。
- [ ] 运行 `pnpm check:doc-coverage`、`pnpm check:doc-paths`、`pnpm check:contract-coverage` 通过。

---

## 五、验收门禁

每个任务完成后至少执行定向测试；合并前执行全量门禁：

| 命令 | 目的 |
| :--- | :--- |
| `pnpm vue-tsc --noEmit` | 类型检查 0 错误 |
| `pnpm test:run` | 单元/契约测试全部通过 |
| `pnpm check` | Biome + i18n + 各类约定守护 |
| `pnpm check:ratchet`、`pnpm check:file-size` | 硬编码样式与文件体量守护 |
| `pnpm check:doc-coverage`、`pnpm check:doc-paths` | 文档覆盖与路径守护 |
| `pnpm check:sdk-boundary`、`pnpm quality:no-raw-fetch` | R1 SDK 边界与禁止裸 fetch |
| `pnpm check:capabilities-sync`、`pnpm check:contract-coverage` | 能力映射与契约覆盖 |
| `pnpm verify:env` | 构建环境档位校验 |
| `pnpm audit:build-secrets`、`pnpm audit:repo-secrets` | 构建产物与仓库密钥扫描 |
| `pnpm test:integration` | staging 契约冒烟（无 staging 时记录阻塞原因） |

R3 落地校验（每次 PR 回答）：
1. 是否复用了现有 SDK/服务层能力，是否新增平行实现；
2. 是否在移动端引入 admin/AI 入口或代码；
3. 移动端前端分支构建是否仍可产出（`TAURI_ENV_PLATFORM=android` 对应构建检查与 `pnpm audit:mobile-bundle`）。

## 六、优先级与依赖

- **第一批（P0，对接正确性与防泄露兜底）：** Task 1 → Task 2 → Task 3 → Task 4 → Task 5。依赖关系：Task 2/3 依赖后端提供 flows 与 errcode 样例；Task 4 依赖后端确认 proof 错误码与灰度。Task 5 可并行。
- **第二批（P1，边界与发布门禁）：** Task 6 → Task 7 → Task 8。Task 7 的 `environment: release` 与 secrets 注入需仓库管理员配合；Task 8 收口文档与冒烟。
- **需后端/运维配合的开放项：** staging 地址与测试账号；`/capabilities`、`/login`、`/register/flows` 响应样例；完整 errcode 表；Client-Proof 服务端 enforce 灰度窗口与时钟偏移/TTL；GitHub `release` environment 审批人与签名 Secrets 注入及轮转。
