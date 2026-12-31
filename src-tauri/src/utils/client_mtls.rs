//! 客户端 mTLS 证书装载与按主机注入。
//!
//! 参考部署已启用 `CLIENT_ACCESS_MTLS_MODE=required`，客户端必须出示由后端 CA
//! 签发的客户端证书。证书与私钥只放在本机（默认 `<app_data_dir>/client-mtls/`，
//! 或通过环境变量显式指定），不进入 WebView、不打包进前端资源。
//!
//! 注入面：
//! 1. Tauri HTTP 插件（`@tauri-apps/plugin-http`）：经 vendored 补丁
//!    `tauri_plugin_http::client_mtls::set_client_mtls` 注入，仅命中允许名单的
//!    https 请求附带证书；
//! 2. Rust 自建 reqwest 客户端（健康检查、管理员校验、上传等）：经
//!    `identity_for_url` 在 [`crate::common::http_client::builder_for`] 注入。
//!
//! 环境变量：
//! - `TJG_CLIENT_MTLS_CERT` / `TJG_CLIENT_MTLS_KEY`：证书与私钥路径（需同时设置）；
//! - `TJG_CLIENT_MTLS_DIR`：证书目录（内含 `client-tjg.pem` 与 `client-tjg.key`）；
//! - `TJG_CLIENT_MTLS_HOSTS`：允许附带证书的主机名单（逗号分隔，覆盖默认的
//!   `backend.base_url` 主机）。
//!
//! 未配置证书时保持禁用（本地开发无需 mTLS）；配置不完整或证书非法时记错误日志并
//! 保持禁用，由服务端 fail-closed 拒绝，不做"假装已启用"的静默降级。

use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};

use reqwest::Identity;
use tracing::{error, info, warn};

const CERT_FILE_NAME: &str = "client-tjg.pem";
const KEY_FILE_NAME: &str = "client-tjg.key";

#[derive(Clone)]
struct Configured {
    identity: Identity,
    /// 原始主机名单条目，匹配交给 `tauri_plugin_http::client_mtls::host_allowed`，
    /// 保证与 HTTP 插件使用同一套归一化/匹配规则。
    allowed_hosts: Vec<String>,
}

static APP_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static CONFIGURED: OnceLock<RwLock<Option<Configured>>> = OnceLock::new();

fn configured_cell() -> &'static RwLock<Option<Configured>> {
    CONFIGURED.get_or_init(|| RwLock::new(None))
}

/// 记录应用私有数据目录，用于推导默认证书目录 `<app_data_dir>/client-mtls`。
pub fn set_app_data_dir(dir: &Path) {
    let _ = APP_DATA_DIR.set(dir.to_path_buf());
}

/// 证书路径解析结果（便于单测覆盖，不直接依赖进程环境变量）。
#[derive(Debug, PartialEq, Eq)]
enum MtlsPaths {
    Disabled,
    Misconfigured(&'static str),
    Enabled { cert: PathBuf, key: PathBuf },
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn resolve_paths_with(
    cert_env: Option<String>,
    key_env: Option<String>,
    dir_env: Option<String>,
    app_data_dir: Option<&Path>,
    exists: &dyn Fn(&Path) -> bool,
) -> MtlsPaths {
    let cert_env = non_empty(cert_env);
    let key_env = non_empty(key_env);
    match (cert_env, key_env) {
        (Some(cert), Some(key)) => MtlsPaths::Enabled {
            cert: PathBuf::from(cert),
            key: PathBuf::from(key),
        },
        (Some(_), None) | (None, Some(_)) => MtlsPaths::Misconfigured(
            "TJG_CLIENT_MTLS_CERT and TJG_CLIENT_MTLS_KEY must be set together",
        ),
        (None, None) => {
            let dir = non_empty(dir_env)
                .map(PathBuf::from)
                .or_else(|| app_data_dir.map(|d| d.join("client-mtls")));
            let Some(dir) = dir else {
                return MtlsPaths::Disabled;
            };
            let cert = dir.join(CERT_FILE_NAME);
            let key = dir.join(KEY_FILE_NAME);
            let has_cert = exists(&cert);
            let has_key = exists(&key);
            match (has_cert, has_key) {
                (true, true) => MtlsPaths::Enabled { cert, key },
                (false, false) => MtlsPaths::Disabled,
                _ => MtlsPaths::Misconfigured(
                    "client mTLS directory contains only one of cert/key; both are required",
                ),
            }
        }
    }
}

fn resolve_paths() -> MtlsPaths {
    let cert_env = std::env::var("TJG_CLIENT_MTLS_CERT").ok();
    let key_env = std::env::var("TJG_CLIENT_MTLS_KEY").ok();
    let dir_env = std::env::var("TJG_CLIENT_MTLS_DIR").ok();
    resolve_paths_with(
        cert_env,
        key_env,
        dir_env,
        APP_DATA_DIR.get().map(|d| d.as_path()),
        &|p| p.is_file(),
    )
}

fn host_entry_from_base_url(base_url: &str) -> Option<String> {
    let parsed = url::Url::parse(base_url).ok()?;
    let host = parsed
        .host_str()?
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some(match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

fn resolve_hosts_from(base_url: &str, env_hosts: Option<String>) -> Vec<String> {
    if let Some(raw) = non_empty(env_hosts) {
        let hosts: Vec<String> = raw
            .split(',')
            .map(|h| h.trim().to_string())
            .filter(|h| !h.is_empty())
            .collect();
        if !hosts.is_empty() {
            return hosts;
        }
    }
    host_entry_from_base_url(base_url).into_iter().collect()
}

fn clear_configured(reason: &str) {
    if let Ok(mut guard) = configured_cell().write() {
        *guard = None;
    }
    tauri_plugin_http::client_mtls::clear_client_mtls();
    if !reason.is_empty() {
        warn!("client mTLS disabled: {}", reason);
    }
}

/// 按当前设置（后端 `base_url` + 环境变量 + 应用数据目录）装载客户端证书并注入
/// Tauri HTTP 插件与 Rust 自建 reqwest 客户端。
///
/// 启动完成加载设置后调用一次；后端地址变更时再调用以更新主机名单。
pub async fn configure(base_url: &str) {
    let hosts = resolve_hosts_from(base_url, std::env::var("TJG_CLIENT_MTLS_HOSTS").ok());
    if hosts.is_empty() {
        error!("client mTLS skipped: no allowed host resolved (check backend base_url)");
        clear_configured("");
        return;
    }

    let (cert_path, key_path) = match resolve_paths() {
        MtlsPaths::Enabled { cert, key } => (cert, key),
        MtlsPaths::Disabled => {
            clear_configured("");
            return;
        }
        MtlsPaths::Misconfigured(reason) => {
            error!("client mTLS misconfigured: {}", reason);
            clear_configured("");
            return;
        }
    };

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(metadata) = tokio::fs::metadata(&key_path).await {
            let mode = metadata.permissions().mode();
            if mode & 0o077 != 0 {
                warn!(
                    "client mTLS private key file is accessible by group/others (mode {:o}); expected 0600",
                    mode & 0o777
                );
            }
        }
    }

    let cert_pem = match tokio::fs::read(&cert_path).await {
        Ok(bytes) => bytes,
        Err(e) => {
            error!(
                "client mTLS failed to read certificate {}: {}",
                cert_path.display(),
                e
            );
            clear_configured("");
            return;
        }
    };
    let key_pem = match tokio::fs::read(&key_path).await {
        Ok(bytes) => bytes,
        Err(e) => {
            error!(
                "client mTLS failed to read private key {}: {}",
                key_path.display(),
                e
            );
            clear_configured("");
            return;
        }
    };

    let mut bundle = cert_pem;
    bundle.extend_from_slice(&key_pem);
    let identity = match Identity::from_pem(&bundle) {
        Ok(identity) => identity,
        Err(e) => {
            error!("client mTLS identity is invalid: {}", e);
            clear_configured("");
            return;
        }
    };

    if let Err(e) = tauri_plugin_http::client_mtls::set_client_mtls(identity.clone(), &hosts) {
        error!("client mTLS rejected by HTTP plugin: {}", e);
        clear_configured("");
        return;
    }

    if let Ok(mut guard) = configured_cell().write() {
        *guard = Some(Configured {
            identity,
            allowed_hosts: hosts.clone(),
        });
    }
    info!(
        "client mTLS enabled for {} allowed host(s): {}",
        hosts.len(),
        hosts.join(", ")
    );
}

/// 目标 URL 命中允许名单（且为 https）时返回客户端证书身份。
pub fn identity_for_url(url: &str) -> Option<Identity> {
    let parsed = url::Url::parse(url).ok()?;
    let guard = configured_cell().read().ok()?;
    let config = guard.as_ref()?;
    if tauri_plugin_http::client_mtls::host_allowed(&parsed, &config.allowed_hosts) {
        Some(config.identity.clone())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_cert_and_key_must_be_paired() {
        let none = |_: &Path| false;
        assert_eq!(
            resolve_paths_with(
                Some("/tmp/c.pem".into()),
                Some("/tmp/c.key".into()),
                None,
                None,
                &none
            ),
            MtlsPaths::Enabled {
                cert: PathBuf::from("/tmp/c.pem"),
                key: PathBuf::from("/tmp/c.key"),
            }
        );
        assert!(matches!(
            resolve_paths_with(Some("/tmp/c.pem".into()), None, None, None, &none),
            MtlsPaths::Misconfigured(_)
        ));
        assert!(matches!(
            resolve_paths_with(None, Some("/tmp/c.key".into()), None, None, &none),
            MtlsPaths::Misconfigured(_)
        ));
        assert_eq!(
            resolve_paths_with(None, None, None, None, &none),
            MtlsPaths::Disabled
        );
    }

    #[test]
    fn default_dir_requires_both_files() {
        let dir = PathBuf::from("/app/data/client-mtls");
        let cert = dir.join(CERT_FILE_NAME);
        let key = dir.join(KEY_FILE_NAME);
        let only_cert = |p: &Path| p == cert;
        let both = |p: &Path| p == cert || p == key;

        assert_eq!(
            resolve_paths_with(None, None, None, Some(Path::new("/app/data")), &only_cert),
            MtlsPaths::Misconfigured(
                "client mTLS directory contains only one of cert/key; both are required"
            )
        );
        assert_eq!(
            resolve_paths_with(None, None, None, Some(Path::new("/app/data")), &both),
            MtlsPaths::Enabled { cert, key }
        );
        assert_eq!(
            resolve_paths_with(None, None, None, Some(Path::new("/app/data")), &|_| false),
            MtlsPaths::Disabled
        );
    }

    #[test]
    fn dir_env_overrides_app_data_dir() {
        let dir = PathBuf::from("/custom/mtls");
        let cert = dir.join(CERT_FILE_NAME);
        let key = dir.join(KEY_FILE_NAME);
        let both = |p: &Path| p == cert || p == key;
        assert_eq!(
            resolve_paths_with(
                None,
                None,
                Some("/custom/mtls".into()),
                Some(Path::new("/app/data")),
                &both
            ),
            MtlsPaths::Enabled { cert, key }
        );
    }

    #[test]
    fn hosts_prefer_env_then_base_url() {
        assert_eq!(
            resolve_hosts_from("https://matrix.test:8443", Some(" a.test , b.test ".into())),
            vec!["a.test".to_string(), "b.test".to_string()]
        );
        assert_eq!(
            resolve_hosts_from("https://matrix.test:8443", None),
            vec!["matrix.test:8443".to_string()]
        );
        assert_eq!(
            resolve_hosts_from("https://Matrix.Test", Some("   ".into())),
            vec!["matrix.test".to_string()]
        );
        assert!(resolve_hosts_from("not a url", None).is_empty());
    }

    #[test]
    fn plugin_host_matcher_requires_https_and_allowlisted_host() {
        let hosts = vec![
            "matrix.test".to_string(),
            "api.example.com:8443".to_string(),
        ];
        let allows = |u: &str| {
            tauri_plugin_http::client_mtls::host_allowed(&url::Url::parse(u).unwrap(), &hosts)
        };
        assert!(allows("https://matrix.test/_matrix/client/versions"));
        assert!(allows("https://api.example.com:8443/path"));
        assert!(!allows("https://api.example.com/path"));
        assert!(!allows("http://matrix.test/_matrix/client/versions"));
        assert!(!allows("https://matrix.test.evil.test/path"));
    }

    #[test]
    fn identity_is_not_attached_when_unconfigured() {
        assert!(identity_for_url("https://matrix.test/_matrix/client/versions").is_none());
        assert!(identity_for_url("not a url").is_none());
    }
}
