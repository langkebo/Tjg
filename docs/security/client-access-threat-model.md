# 客户端接入安全威胁模型（app_only / mTLS / 应用证明）

> 关联方案：`synapse-rust/docs/CLIENT_ACCESS_SECURITY_OPTIMIZATION_2026-12-27.md`（F-07 / F-08 与第六章）
> 状态：**客户端侧 F-07 可观测性与签名 oracle 边界、mTLS 证书接入已按此模型落地（2026-12-28）**。
> 本文只描述客户端（Tjg）的信任边界与残余风险；服务端策略、nonce 防重放、告警与证书吊销以方案文档与后端实现为准。

## 1. 资产与信任边界

| 资产 | 持有方 | 说明 |
|---|---|---|
| 后端 Token 签名私钥、email HMAC、password pepper、attestation 共享 Token | 仅服务端 | 永不下发客户端，不进入安装包、镜像或仓库 |
| 每个安装实例的设备私钥（P-256） | 客户端 Rust 侧（安全存储 / 硬件密钥） | 私钥不导出到 WebView JS；JS 只能调用绑定好的签名命令 |
| 客户端 mTLS 证书与私钥 | 客户端 Rust 侧（本机文件，权限 0600） | 仅对允许名单内的 https 主机出示；不进入 WebView、不打包进前端资源 |
| access / refresh token | 客户端 Rust 侧安全存储 | WebView 只在请求期按需取用，不落明文日志 |
| 应用证明（Play Integrity / DeviceCheck） | 平台 + 服务端校验 | 证明采集在 Rust/原生侧，客户端只上报凭据 |

信任边界：

```text
[本地 WebView（JS）]  --IPC-->  [Rust 核心：设备身份 / Proof 签名 / mTLS / 安全存储]  --TLS(mTLS)-->  [Nginx / synapse-rust]
         ^ 被视为可能被 XSS / 依赖投毒攻破的"不可信执行环境"                                         ^
         | 仍受 Tauri capability/权限白名单与 Rust 命令参数校验约束                                     | 服务端策略最终裁决
```

**核心结论**：客户端被逆向或 WebView 被攻破，无法获得后端密钥，也无法长期伪造身份；但攻击者可以在**应用运行期间**借用 Rust 侧签名命令作为**签名 oracle**。客户端侧只能收敛该 oracle 的能力面，最终止损依赖服务端策略。

## 2. WebView 被攻破时的签名 oracle 边界（F-07）

### 2.1 攻击者能做什么

WebView 内的恶意 JS（XSS、被投毒的依赖、被钓鱼的 `tauri://localhost` 页面）可以：

- 调用暴露给前端的 Tauri 命令，包括 Proof 签名（`sign_proof`，入参为 method / path+query / 可选 token）；
- 读取 WebView 可访问的内容（渲染的页面、内存中的响应、localStorage 中非敏感状态）；
- 通过 `@tauri-apps/plugin-http` 发起被 capability 范围允许的请求。

### 2.2 攻击者不能做什么（边界）

- **不能导出设备私钥**：私钥只存在于 Rust 安全存储/硬件密钥；签名命令只返回签名头，不提供导出接口；硬件后端失败时按 §4 显式降级并上报，不静默换钥。
- **不能伪造 Proof 的绑定维度**：签名输入固定包含 `(method, path+query, token_hash, timestamp, nonce)`，其中：
  - `X-Tjg-Token-Hash` 把 Proof 绑定到具体 access token（跨账号/跨 token 不可重放）；
  - `X-Tjg-Proof-Nonce` 单次有效，服务端按 nonce 缓存拒绝重放；
  - 时间戳受服务端 ±5s 窗口约束（客户端登录前用响应 `Date` 校准，见 §3）。
- **不能把 Proof 用于未签名的端点或方法**：签名覆盖方法与完整 path+query，篡改任一维度导致验签失败。
- **不能把 mTLS 客户端证书带到第三方主机**：见 §5（主机白名单 + 重定向不出名单）。
- **不能拿到服务端密钥**：后端密钥只存在于服务端环境/挂载文件。

### 2.3 残余风险（必须由服务端兜底）

签名 oracle 本身无法在客户端彻底消除：只要应用在合法会话内运行，被攻破的 WebView 就能让 Rust 对合法形状的请求签名。因此最终防线在服务端：

1. 所有业务 API 强制 `app_only` + Origin 校验 + Proof 验签 + token 绑定（`(user_id, device_id, install_id)`）；
2. nonce 单次消费与有效期、时间窗限制，阻止任意重放与批量预签名；
3. mTLS `required` 把网络入口收敛到持有合法客户端证书的安装实例，证书可按安装吊销并走 CRL；
4. 平台应用证明（Android/iOS required / desktop exempt）提高伪造客户端门槛；
5. 对高风险端点做服务端速率限制与审计告警（`M_CLIENT_REVOKED` / `M_CLIENT_BINDING_MISMATCH` / `M_CLIENT_FORBIDDEN` 可观测）。

结论：**不承诺"WebView 被攻破时仍绝对安全"，承诺的是"后端密钥不可得 + 签名能力限定在合法请求形状 + 可吊销可审计 + 重放被服务端拒绝"**。

## 3. 时钟偏移、证明失败与密钥降级的可见性（F-07）

| 场景 | 客户端行为 | 用户可见性 |
|---|---|---|
| 本机时钟偏移 | 登录前及收到带 `Date` 的响应时校准偏移；签名使用校准后时间戳 | 不打断用户，日志记录偏移量 |
| `M_CLIENT_ATTESTATION_REQUIRED` | 不重试；上报拒绝事件 | "需要更新客户端后才能继续使用" |
| `M_CLIENT_ATTESTATION_UNAVAILABLE`（503） | 仅对可重放请求做最多 2 次指数退避（300ms/600ms）重试，耗尽后上报 | "应用证明服务暂不可用，请稍后重试" |
| `M_CLIENT_FORBIDDEN` | 不重试；上报拒绝事件 | 平台/来源不受支持提示 |
| `M_CLIENT_REVOKED` | 清理会话并重置本地设备身份（重新注册绑定） | 提示设备已被吊销并需重新登录 |
| `M_CLIENT_BINDING_MISMATCH` | 清理会话并要求重新登录 | 登录设备与当前会话不匹配提示 |
| 硬件密钥不可用降级为软件密钥 | 通过 `X-Tjg-Key-Backing` 上报 backing；持久化告警状态，契约校验脚本覆盖 | 警告提示"设备硬件密钥不可用，已降级为软件密钥存储" |

相关实现与测试：
- `src/services/matrix/network/clientAuthProof.ts`（校准、签名、key backing）、`src/services/matrix/network/clientProofFetchHandler.ts`（拒绝分类与重试边界）
- `src/services/matrix/network/sessionInvalidNotifier.ts`、`src/composables/app/clientProofRejectedHandler.ts`
- `src/common/errorCodeMaps.ts`、`locales/{zh-CN,en}/error.json`
- `e2e/client-proof.spec.ts`（媒体、访客、吊销、刷新、匿名首次绑定、时钟校准、降级告警）

## 4. 客户端 mTLS 证书装载（Phase 3）

参考部署 `CLIENT_ACCESS_MTLS_MODE=required`，客户端必须出示由后端 CA 签发的客户端证书。

### 4.1 证书放置（按优先级）

1. 环境变量显式指定：`TJG_CLIENT_MTLS_CERT` + `TJG_CLIENT_MTLS_KEY`（必须成对出现）；
2. `TJG_CLIENT_MTLS_DIR` 目录下的 `client-tjg.pem` + `client-tjg.key`；
3. 默认 `<app_data_dir>/client-mtls/client-tjg.pem` + `client-tjg.key`。

只放了一个文件（证书或私钥缺一）视为配置错误：记 error 日志并保持禁用，由服务端 fail-closed 拒绝。
Unix 上私钥文件权限宽于 `0600` 时记 warning。

### 4.2 主机名单（防证书外泄）

- 默认取当前 `backend.base_url` 的 `host[:port]`（设置变更后重新装载）；
- 可用 `TJG_CLIENT_MTLS_HOSTS`（逗号分隔）显式覆盖；
- 仅对 **https** 且命中名单的请求附加证书；
- 命中名单的请求在 HTTP 插件内使用自定义重定向策略：3xx 若跳出名单立即停止跟随（不把证书带到第三方主机）；未命中名单的请求保持原行为。

### 4.3 注入面

- Tauri HTTP 插件（`@tauri-apps/plugin-http` 的 native fetch）：`src-tauri/vendor/tauri-plugin-http` 本地补丁，`vendor/README` 记录改动点；
- Rust 自建 reqwest 客户端（健康检查、管理员校验、文件上传等）：`src-tauri/src/common/http_client.rs::builder_for` 统一注入，`no_redirect_builder` 继承；
- 装载逻辑：`src-tauri/src/utils/client_mtls.rs`；启动加载配置后与 `update_settings` 时触发 `configure(base_url)`。

### 4.4 未覆盖范围与后续

- 当前 SDK / 客户端 HTTP 流量均经 HTTP（long-poll）而非 WebSocket，无独立 WS 客户端证书注入面；若后续启用 WS，需在 rustls 连接器上以 `with_client_auth_cert` 注入同一证书/私钥；
- 当前不监听证书文件变化做热重载：替换证书文件后需重启应用，或修改设置触发 `configure(base_url)` 重新装载；
- 证书轮换/吊销由后端 CA 与 CRL 负责，客户端按下方流程更新文件。

### 4.5 获取 / 轮换 / 吊销恢复（`scripts/provision-client-mtls.mjs`）

```bash
# 获取/轮换：校验证书与私钥匹配且未过期，原子写入 <app_data_dir>/client-mtls/（key 0600）
pnpm mtls:provision -- --cert certs/client-mtls/client-tjg.pem --key certs/client-mtls/client-tjg.key
# 仅校验不写入；指定其他数据目录（默认与 Tauri app_data_dir 一致：darwin 为 ~/Library/Application Support/com.tjg.pc）
node scripts/provision-client-mtls.mjs --cert ... --key ... --data-dir <dir> --dry-run
# 查看已安装状态（不匹配/过期/损坏时退出码 1）
pnpm mtls:status
```

- 写入前先用 Node 内置 `crypto` 校验证书/私钥匹配与有效期，先写临时文件再 `rename`，写入失败不破坏已安装有效证书；
- **轮换**：后端 `bash scripts/ops/client_mtls_cert.sh issue <cn> <days>` 签发新证书 → 运行 `pnpm mtls:provision` 覆盖 → 重启应用；
- **吊销恢复**：后端 `bash scripts/ops/client_mtls_cert.sh revoke <cn>` 并刷新 CRL（客户端握手被拒，返回 `403 M_CLIENT_FORBIDDEN`）→ 重新 `issue` → `pnpm mtls:provision` 覆盖 → 重启应用；若吊销期间客户端已重置设备身份，重启后按正常流程重新绑定；
- 环境变量/自定义目录（`TJG_CLIENT_MTLS_CERT/KEY`、`TJG_CLIENT_MTLS_DIR`）仍按 §4.1 优先级生效，脚本只负责默认数据目录。

## 5. 验证入口

```bash
# Rust：mTLS 配置解析、主机匹配、插件补丁
cargo test --manifest-path src-tauri/Cargo.toml --lib client_mtls

# 前端：证明链路、拒绝提示、构建环境强制 enforce、签名 key 不落包
pnpm vitest run src/services/matrix/network/__tests__/clientAuthProof.test.ts \
  src/services/matrix/network/__tests__/clientProofFetch.test.ts \
  src/services/matrix/network/__tests__/sessionInvalidNotifier.test.ts \
  src/__tests__/buildSecretScan.test.ts \
  tests/lint/validate-env-hardening.test.ts \
  tests/lint/check-tauri-plugin-parity.test.ts \
  tests/lint/provision-client-mtls.test.ts

# 证书供应脚本（校验真实证书但不写入）
node scripts/provision-client-mtls.mjs --cert certs/client-mtls/client-tjg.pem \
  --key certs/client-mtls/client-tjg.key --data-dir /tmp/tjg-mtls-dry --dry-run

# E2E（需本地服务与凭据）
pnpm test:e2e --grep "client proof"
```
