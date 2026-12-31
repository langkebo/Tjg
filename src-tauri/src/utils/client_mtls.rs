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

use base64::Engine as _;
use reqwest::Identity;
use sha2::{Digest, Sha256};
use tracing::{error, info, warn};

const CERT_FILE_NAME: &str = "client-tjg.pem";
const KEY_FILE_NAME: &str = "client-tjg.key";
#[cfg(desktop)]
const KEYCHAIN_SERVICE: &str = "com.tjg.pc.client-mtls";
const KEYCHAIN_ACCOUNT_DEFAULT: &str = "default";

fn keychain_account(credential_id: Option<&str>) -> String {
    non_empty(credential_id.map(str::to_string))
        .or_else(|| non_empty(std::env::var("TJG_CLIENT_MTLS_CREDENTIAL_ID").ok()))
        .unwrap_or_else(|| KEYCHAIN_ACCOUNT_DEFAULT.to_string())
}

fn normalize_fingerprint(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn pem_certificate_der(pem: &[u8]) -> Option<Vec<u8>> {
    let text = std::str::from_utf8(pem).ok()?;
    let begin = "-----BEGIN CERTIFICATE-----";
    let end = "-----END CERTIFICATE-----";
    let start = text.find(begin)? + begin.len();
    let rest = &text[start..];
    let stop = rest.find(end)?;
    let encoded: String = rest[..stop]
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()
}

fn cert_sha256_hex(pem: &[u8]) -> Option<String> {
    let der = pem_certificate_der(pem)?;
    let digest = Sha256::digest(&der);
    Some(
        digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>(),
    )
}

fn expected_fingerprint_from_env() -> Option<String> {
    non_empty(std::env::var("TJG_CLIENT_MTLS_CERT_SHA256").ok())
        .map(|fp| normalize_fingerprint(&fp))
}

fn verify_expected_fingerprint(cert_pem: &[u8]) -> Result<(), String> {
    let Some(expected) = expected_fingerprint_from_env() else {
        return Ok(());
    };
    let actual =
        cert_sha256_hex(cert_pem).ok_or_else(|| "certificate is not valid PEM".to_string())?;
    if actual != expected {
        return Err(
            "client mTLS certificate SHA-256 does not match TJG_CLIENT_MTLS_CERT_SHA256"
                .to_string(),
        );
    }
    Ok(())
}

fn encode_keychain_payload(bundle: &[u8]) -> Result<String, String> {
    let fingerprint =
        cert_sha256_hex(bundle).ok_or_else(|| "certificate is not valid PEM".to_string())?;
    let text =
        std::str::from_utf8(bundle).map_err(|_| "identity bundle is not UTF-8 PEM".to_string())?;
    Ok(format!("sha256={fingerprint}\n{text}"))
}

fn decode_keychain_payload(payload: &str) -> Option<Vec<u8>> {
    let (header, bundle) = payload.split_once('\n')?;
    let recorded = header.strip_prefix("sha256=")?;
    let bundle_bytes = bundle.as_bytes();
    let actual = cert_sha256_hex(bundle_bytes)?;
    if normalize_fingerprint(recorded) != actual {
        return None;
    }
    Some(bundle_bytes.to_vec())
}

#[cfg(desktop)]
fn load_keychain_bundle(account: &str) -> Result<Option<Vec<u8>>, String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, account)
        .map_err(|e| format!("keychain init failed: {e}"))?;
    match entry.get_password() {
        Ok(payload) => decode_keychain_payload(&payload).map(Some).ok_or_else(|| {
            "keychain identity payload is corrupted or fingerprint mismatch".to_string()
        }),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("keychain read failed: {e}")),
    }
}

#[cfg(not(desktop))]
fn load_keychain_bundle(_account: &str) -> Result<Option<Vec<u8>>, String> {
    Ok(None)
}

#[cfg(desktop)]
fn store_keychain_bundle(account: &str, bundle: &[u8]) -> Result<String, String> {
    let payload = encode_keychain_payload(bundle)?;
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, account)
        .map_err(|e| format!("keychain init failed: {e}"))?;
    entry
        .set_password(&payload)
        .map_err(|e| format!("keychain write failed: {e}"))?;
    cert_sha256_hex(bundle).ok_or_else(|| "certificate is not valid PEM".to_string())
}

#[cfg(not(desktop))]
fn store_keychain_bundle(_account: &str, _bundle: &[u8]) -> Result<String, String> {
    Err("system keychain is only available on desktop".to_string())
}

/// 从固定分发目录（或轮换临时文件）导入客户端 mTLS 身份到系统钥匙串。
///
/// 仅由原生层读取证书与私钥文件，JS 只能传路径/凭证 ID 并拿回公开的证书指纹；
/// 明文私钥不会穿过 IPC，也不会返回给 WebView。导入成功后可按需删除源文件。
pub async fn import_identity_from_files(
    cert_path: &str,
    key_path: &str,
    credential_id: Option<&str>,
    remove_sources: bool,
) -> Result<String, String> {
    let cert_path = PathBuf::from(cert_path);
    let key_path = PathBuf::from(key_path);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = tokio::fs::metadata(&key_path)
            .await
            .map_err(|e| format!("failed to stat private key: {e}"))?;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(
                "private key file must not be accessible by group/others (chmod 600)".to_string(),
            );
        }
    }
    let cert_pem = tokio::fs::read(&cert_path)
        .await
        .map_err(|e| format!("failed to read certificate: {e}"))?;
    let key_pem = tokio::fs::read(&key_path)
        .await
        .map_err(|e| format!("failed to read private key: {e}"))?;
    verify_expected_fingerprint(&cert_pem)?;
    let mut bundle = cert_pem;
    bundle.extend_from_slice(&key_pem);
    Identity::from_pem(&bundle).map_err(|e| format!("client mTLS identity is invalid: {e}"))?;
    let account = keychain_account(credential_id);
    let fingerprint = store_keychain_bundle(&account, &bundle)?;
    if remove_sources {
        let _ = tokio::fs::remove_file(&cert_path).await;
        let _ = tokio::fs::remove_file(&key_path).await;
    }
    info!(
        "client mTLS identity imported to system keychain (credential_id={}, sha256={})",
        account, fingerprint
    );
    Ok(fingerprint)
}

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

    // 优先级：显式环境变量路径（仅 dev/测试覆盖）> 系统钥匙串固定身份 > 历史文件回退。
    // 生产态固定身份由钥匙串加载；文件仅用于尚未迁移的旧安装或显式开发凭证包。
    let path_override_allowed = cfg!(debug_assertions)
        || matches!(
            std::env::var("TJG_CLIENT_MTLS_ALLOW_PATH_OVERRIDE")
                .ok()
                .as_deref(),
            Some("1") | Some("true")
        );
    let explicit_path_override = path_override_allowed
        && (non_empty(std::env::var("TJG_CLIENT_MTLS_CERT").ok()).is_some()
            || non_empty(std::env::var("TJG_CLIENT_MTLS_KEY").ok()).is_some());
    if !path_override_allowed
        && (non_empty(std::env::var("TJG_CLIENT_MTLS_CERT").ok()).is_some()
            || non_empty(std::env::var("TJG_CLIENT_MTLS_KEY").ok()).is_some())
    {
        warn!("client mTLS path override env vars are ignored in release builds by default");
    }
    let account = keychain_account(None);
    let mut bundle: Option<Vec<u8>> = None;
    let mut source = "file fallback (migrate with import_client_mtls_identity)";
    if !explicit_path_override {
        match tokio::task::spawn_blocking(move || load_keychain_bundle(&account)).await {
            Ok(Ok(Some(bytes))) => {
                bundle = Some(bytes);
                source = "system keychain";
            }
            Ok(Ok(None)) => {}
            Ok(Err(e)) => warn!(
                "client mTLS keychain unavailable, falling back to file: {}",
                e
            ),
            Err(e) => warn!(
                "client mTLS keychain task failed, falling back to file: {}",
                e
            ),
        }
    }

    if bundle.is_none() {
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
        let mut file_bundle = cert_pem;
        file_bundle.extend_from_slice(&key_pem);
        bundle = Some(file_bundle);
    }

    let bundle = bundle.expect("bundle checked above");
    if let Err(reason) = verify_expected_fingerprint(&bundle) {
        error!("client mTLS fingerprint check failed: {}", reason);
        clear_configured("");
        return;
    }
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
        "client mTLS enabled from {} for {} allowed host(s): {}",
        source,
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

    #[test]
    fn keychain_payload_roundtrip_and_tamper_check() {
        let cert_der = b"unit-test-cert-der";
        let cert_b64 = base64::engine::general_purpose::STANDARD.encode(cert_der);
        let cert_pem =
            format!("-----BEGIN CERTIFICATE-----\n{cert_b64}\n-----END CERTIFICATE-----\n");
        let mut bundle = cert_pem.into_bytes();
        let private_key_header = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
        let private_key_footer = ["-----END", "PRIVATE KEY-----"].join(" ");
        bundle.extend_from_slice(
            format!("{private_key_header}\nAAAA\n{private_key_footer}\n").as_bytes(),
        );

        let fingerprint = cert_sha256_hex(&bundle).expect("fingerprint");
        assert_eq!(fingerprint.len(), 64);
        let payload = encode_keychain_payload(&bundle).expect("payload");
        assert_eq!(
            decode_keychain_payload(&payload).as_deref(),
            Some(bundle.as_slice())
        );

        let tampered = payload.replace("BEGIN CERTIFICATE", "BEGIN CERTIFICATF");
        assert!(decode_keychain_payload(&tampered).is_none());
        assert!(decode_keychain_payload("garbage").is_none());
    }

    #[test]
    fn fingerprint_normalization_accepts_colons_and_uppercase() {
        assert_eq!(normalize_fingerprint("AA:bb:01:ff"), "aabb01ff".to_string());
    }
}
