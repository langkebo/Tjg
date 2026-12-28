# vendored tauri-plugin-http (mTLS patch)

来源：`tauri-plugin-http` 2.5.9（Apache-2.0 / MIT）。

上游在每次 `fetch` 时自建 `reqwest::ClientBuilder`，没有注入客户端证书（`reqwest::Identity`）的入口。
本目录仅做最小增量：

- 新增 `src/client_mtls.rs`：进程级 mTLS 配置（身份 + 允许主机名单）与 `host_allowed` 匹配；
- `src/lib.rs` 导出 `client_mtls`；
- `src/commands.rs::fetch` 在命中允许名单的 https 请求上附加 `Identity`，并用自定义重定向策略把 3xx 限制在同一名单内。

升级上游时：拉取新版本源码覆盖本目录，再重新应用上述三处改动与 `[patch.crates-io]`（`src-tauri/Cargo.toml`）。
