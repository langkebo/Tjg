//! 客户端 mTLS 证书装载与按主机注入。
//!
//! 参考部署已启用 `CLIENT_ACCESS_MTLS_MODE=required`，客户端必须出示由后端 CA
//! 签发的客户端证书。证书与私钥只保存在本机安全存储中（桌面/iOS 使用系统钥匙串，
//! Android 使用 Android Keystore 加密；历史明文 PEM 位于 `<app_data_dir>/client-mtls/`，
//! 会在发布构建或移动端启动时迁移并删除），不进入 WebView、不打包进前端资源。
//!
//! 注入面：
//! 1. Tauri HTTP 插件（`@tauri-apps/plugin-http`）：经 vendored 补丁
//!    `tauri_plugin_http::client_mtls::set_client_mtls` 注入，仅命中允许名单的
//!    https 请求附带证书；
//! 2. Rust 自建 reqwest 客户端（健康检查、管理员校验、上传等）：经
//!    `identity_for_url` 在 [`crate::common::http_client::builder_for`] 注入。
//!
//! 环境变量（仅 debug 构建生效，发布构建忽略路径与主机覆盖）：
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

use super::client_mtls_public_config::{self, ClientPublicConfig, KEYCHAIN_SERVICE_DEFAULT};

const CERT_FILE_NAME: &str = "client-tjg.pem";
const KEY_FILE_NAME: &str = "client-tjg.key";
const KEYCHAIN_ACCOUNT_DEFAULT: &str = "default";

fn keychain_service(config: Option<&ClientPublicConfig>) -> String {
    config
        .map(ClientPublicConfig::keychain_service)
        .unwrap_or_else(|| KEYCHAIN_SERVICE_DEFAULT.to_string())
}

fn keychain_account(credential_id: Option<&str>, config: Option<&ClientPublicConfig>) -> String {
    if let Some(credential_id) = non_empty(credential_id.map(str::to_string)) {
        return credential_id;
    }
    if let Some(config) = config {
        return config.keychain_account();
    }
    if cfg!(debug_assertions)
        && let Some(value) = non_empty(std::env::var("TJG_CLIENT_MTLS_CREDENTIAL_ID").ok())
    {
        return value;
    }
    KEYCHAIN_ACCOUNT_DEFAULT.to_string()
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
        .filter(|fp| !fp.is_empty())
}

fn verify_certificate_fingerprint(cert_pem: &[u8], expected: Option<&str>) -> Result<(), String> {
    let Some(expected) = expected
        .map(normalize_fingerprint)
        .filter(|fp| !fp.is_empty())
    else {
        return Ok(());
    };
    let actual =
        cert_sha256_hex(cert_pem).ok_or_else(|| "certificate is not valid PEM".to_string())?;
    if actual != expected {
        return Err(format!(
            "client mTLS certificate SHA-256 does not match expected fingerprint (expected={expected}, actual={actual})"
        ));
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

#[cfg(any(desktop, target_os = "ios", test))]
fn verify_keychain_readback(expected: &[u8], stored_payload: &str) -> Result<(), String> {
    let decoded = decode_keychain_payload(stored_payload).ok_or_else(|| {
        "keychain identity payload is corrupted or fingerprint mismatch".to_string()
    })?;
    if decoded != expected {
        return Err("keychain read-back payload does not match imported identity".to_string());
    }
    Ok(())
}

async fn remove_plaintext_identity_files(cert_path: &Path, key_path: &Path) -> Result<(), String> {
    let mut failures = Vec::new();
    for (label, path) in [("private key", key_path), ("certificate", cert_path)] {
        match tokio::fs::remove_file(path).await {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => failures.push(format!("{label} {}: {e}", path.display())),
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

/// 是否应把历史明文身份迁移到平台安全存储并清理残留文件。
///
/// 桌面端仅发布构建启用（保留 dev 固定凭证包）；移动端始终启用，
/// 不允许在应用私有目录长期保留明文 PEM。
fn should_migrate_legacy_file(desktop: bool, mobile: bool, debug: bool) -> bool {
    mobile || (desktop && !debug)
}

#[cfg(any(desktop, target_os = "ios"))]
fn load_keychain_bundle(service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
    let entry =
        keyring::Entry::new(service, account).map_err(|e| format!("keychain init failed: {e}"))?;
    match entry.get_password() {
        Ok(payload) => decode_keychain_payload(&payload).map(Some).ok_or_else(|| {
            "keychain identity payload is corrupted or fingerprint mismatch".to_string()
        }),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("keychain read failed: {e}")),
    }
}

#[cfg(any(desktop, target_os = "ios"))]
fn store_keychain_bundle(service: &str, account: &str, bundle: &[u8]) -> Result<String, String> {
    let payload = encode_keychain_payload(bundle)?;
    let entry =
        keyring::Entry::new(service, account).map_err(|e| format!("keychain init failed: {e}"))?;
    entry
        .set_password(&payload)
        .map_err(|e| format!("keychain write failed: {e}"))?;
    let readback = keyring::Entry::new(service, account)
        .map_err(|e| format!("keychain read-back init failed: {e}"))?
        .get_password()
        .map_err(|e| format!("keychain read-back failed: {e}"))?;
    verify_keychain_readback(bundle, &readback)?;
    cert_sha256_hex(bundle).ok_or_else(|| "certificate is not valid PEM".to_string())
}

#[cfg(target_os = "android")]
fn android_keystore_identity_path(service: &str, account: &str) -> Option<PathBuf> {
    let dir = APP_DATA_DIR.get()?.join("client-mtls-keystore");
    let mut hasher = Sha256::new();
    hasher.update(service.as_bytes());
    hasher.update(b"\0");
    hasher.update(account.as_bytes());
    let digest = hasher.finalize();
    let name: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    Some(dir.join(format!("{name}.enc")))
}

#[cfg(target_os = "android")]
fn load_keychain_bundle(service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
    let path = android_keystore_identity_path(service, account)
        .ok_or_else(|| "Android keystore unavailable: app data dir not initialized".to_string())?;
    let payload = match std::fs::read_to_string(&path) {
        Ok(payload) => payload,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Android keystore read failed: {e}")),
    };
    let decrypted = super::android_keystore::decrypt(payload.trim())
        .ok_or_else(|| "Android keystore decrypt failed".to_string())?;
    decode_keychain_payload(&decrypted)
        .map(Some)
        .ok_or_else(|| {
            "Android keystore identity payload is corrupted or fingerprint mismatch".to_string()
        })
}

#[cfg(target_os = "android")]
fn store_keychain_bundle(service: &str, account: &str, bundle: &[u8]) -> Result<String, String> {
    let payload = encode_keychain_payload(bundle)?;
    let path = android_keystore_identity_path(service, account)
        .ok_or_else(|| "Android keystore unavailable: app data dir not initialized".to_string())?;
    let Some(parent) = path.parent() else {
        return Err("Android keystore path has no parent directory".to_string());
    };
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("Android keystore directory create failed: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    }
    let encrypted = super::android_keystore::encrypt(&payload)
        .ok_or_else(|| "Android keystore encrypt failed".to_string())?;
    let tmp_path = path.with_extension("enc.tmp");
    if let Err(e) = std::fs::write(&tmp_path, encrypted.as_bytes()) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Android keystore file write failed: {e}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600));
    }
    if let Err(e) = std::fs::rename(&tmp_path, &path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Android keystore file finalize failed: {e}"));
    }
    match load_keychain_bundle(service, account) {
        Ok(Some(readback)) if readback == bundle => {
            cert_sha256_hex(bundle).ok_or_else(|| "certificate is not valid PEM".to_string())
        }
        _ => {
            let _ = std::fs::remove_file(&path);
            Err("Android keystore read-back payload does not match imported identity".to_string())
        }
    }
}

#[cfg(not(any(desktop, target_os = "ios", target_os = "android")))]
fn load_keychain_bundle(_service: &str, _account: &str) -> Result<Option<Vec<u8>>, String> {
    Ok(None)
}

#[cfg(not(any(desktop, target_os = "ios", target_os = "android")))]
fn store_keychain_bundle(_service: &str, _account: &str, _bundle: &[u8]) -> Result<String, String> {
    Err("system secure storage is unavailable on this platform".to_string())
}

/// 从固定分发目录（或轮换临时文件）导入客户端 mTLS 身份到系统安全存储。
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
    let public_config = resolve_public_config()?.map(|(_, config)| config);
    if public_config.is_none() && !cfg!(debug_assertions) {
        return Err(
            "client mTLS public-config.json is required to import identity in release builds"
                .to_string(),
        );
    }
    if let (Some(config), Some(requested)) = (public_config.as_ref(), credential_id) {
        let expected_account = config.keychain_account();
        let expected_id = config.mtls.credential_id.as_str();
        if requested != expected_id && requested != expected_account {
            return Err(format!(
                "credential_id {requested:?} does not match public-config.json credentialId {expected_id:?}"
            ));
        }
    }
    let expected_fingerprint = public_config
        .as_ref()
        .map(|config| config.mtls.cert_sha256.clone())
        .or_else(|| {
            if cfg!(debug_assertions) {
                expected_fingerprint_from_env()
            } else {
                None
            }
        });
    verify_certificate_fingerprint(&cert_pem, expected_fingerprint.as_deref())?;
    let mut bundle = cert_pem;
    bundle.extend_from_slice(&key_pem);
    Identity::from_pem(&bundle).map_err(|e| format!("client mTLS identity is invalid: {e}"))?;
    let service = keychain_service(public_config.as_ref());
    let account = keychain_account(credential_id, public_config.as_ref());
    let fingerprint = store_keychain_bundle(&service, &account, &bundle)?;
    if remove_sources && let Err(e) = remove_plaintext_identity_files(&cert_path, &key_path).await {
        error!(
            "client mTLS identity imported to secure storage, but removing plaintext source files failed: {}",
            e
        );
    }
    info!(
        "client mTLS identity imported to system secure storage (credential_id={}, sha256={})",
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
static RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();
static CONFIGURED: OnceLock<RwLock<Option<Configured>>> = OnceLock::new();

fn configured_cell() -> &'static RwLock<Option<Configured>> {
    CONFIGURED.get_or_init(|| RwLock::new(None))
}

/// 记录应用私有数据目录，用于推导默认证书目录 `<app_data_dir>/client-mtls`。
pub fn set_app_data_dir(dir: &Path) {
    let _ = APP_DATA_DIR.set(dir.to_path_buf());
}

/// 记录应用资源目录，用于在发布包中查找构建期 `public-config.json`。
pub fn set_resource_dir(dir: &Path) {
    let _ = RESOURCE_DIR.set(dir.to_path_buf());
}

fn resolve_public_config() -> Result<Option<(PathBuf, ClientPublicConfig)>, String> {
    client_mtls_public_config::load_configured(
        std::env::var("TJG_CLIENT_MTLS_PUBLIC_CONFIG").ok(),
        cfg!(debug_assertions),
        APP_DATA_DIR.get().map(|d| d.as_path()),
        RESOURCE_DIR.get().map(|d| d.as_path()),
    )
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
    // 发布构建禁止通过运行时环境变量覆盖证书/私钥路径，仅允许应用私有目录回退。
    let (cert_env, key_env, dir_env) = if cfg!(debug_assertions) {
        (
            std::env::var("TJG_CLIENT_MTLS_CERT").ok(),
            std::env::var("TJG_CLIENT_MTLS_KEY").ok(),
            std::env::var("TJG_CLIENT_MTLS_DIR").ok(),
        )
    } else {
        (None, None, None)
    };
    resolve_paths_with(
        cert_env,
        key_env,
        dir_env,
        APP_DATA_DIR.get().map(|d| d.as_path()),
        &|p| p.is_file(),
    )
}

fn default_identity_paths() -> Option<(PathBuf, PathBuf)> {
    let dir = APP_DATA_DIR.get()?.join("client-mtls");
    Some((dir.join(CERT_FILE_NAME), dir.join(KEY_FILE_NAME)))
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
    let public_config = match resolve_public_config() {
        Ok(Some((path, config))) => {
            info!("client mTLS public config loaded from {}", path.display());
            Some(config)
        }
        Ok(None) => {
            if cfg!(debug_assertions) {
                warn!("client mTLS public-config.json not found; using legacy dev configuration");
                None
            } else {
                error!("client mTLS disabled: public-config.json is required in release builds");
                clear_configured("");
                return;
            }
        }
        Err(e) => {
            error!("client mTLS public config rejected: {}", e);
            clear_configured("");
            return;
        }
    };

    let hosts = match public_config.as_ref() {
        Some(config) => config.mtls.allowed_hosts.clone(),
        None => resolve_hosts_from(base_url, std::env::var("TJG_CLIENT_MTLS_HOSTS").ok()),
    };
    if hosts.is_empty() {
        error!("client mTLS skipped: no allowed host resolved (check backend base_url)");
        clear_configured("");
        return;
    }

    // 优先级：显式环境变量路径（仅 debug/测试覆盖）> 系统钥匙串固定身份 > 历史文件回退。
    // 生产态固定身份由钥匙串加载；文件仅用于尚未迁移的旧安装或显式开发凭证包。
    let path_override_allowed = cfg!(debug_assertions);
    let explicit_path_override = path_override_allowed
        && (non_empty(std::env::var("TJG_CLIENT_MTLS_CERT").ok()).is_some()
            || non_empty(std::env::var("TJG_CLIENT_MTLS_KEY").ok()).is_some());
    if !path_override_allowed
        && (non_empty(std::env::var("TJG_CLIENT_MTLS_CERT").ok()).is_some()
            || non_empty(std::env::var("TJG_CLIENT_MTLS_KEY").ok()).is_some())
    {
        warn!("client mTLS path override env vars are ignored in release builds");
    }
    let service = keychain_service(public_config.as_ref());
    let account = keychain_account(None, public_config.as_ref());
    let mut bundle: Option<Vec<u8>> = None;
    let mut source = "file fallback (migrate with import_client_mtls_identity)";
    let mut loaded_from_keychain = false;
    let mut loaded_from_file: Option<(PathBuf, PathBuf)> = None;
    if !explicit_path_override {
        let load_service = service.clone();
        let load_account = account.clone();
        match tokio::task::spawn_blocking(move || {
            load_keychain_bundle(&load_service, &load_account)
        })
        .await
        {
            Ok(Ok(Some(bytes))) => {
                bundle = Some(bytes);
                source = "system secure storage";
                loaded_from_keychain = true;
            }
            Ok(Ok(None)) => {}
            Ok(Err(e)) => warn!(
                "client mTLS secure storage unavailable, falling back to file: {}",
                e
            ),
            Err(e) => warn!(
                "client mTLS secure storage task failed, falling back to file: {}",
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

        loaded_from_file = Some((cert_path.clone(), key_path.clone()));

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
    let expected_fingerprint = public_config
        .as_ref()
        .map(|config| config.mtls.cert_sha256.clone())
        .or_else(|| {
            if cfg!(debug_assertions) {
                expected_fingerprint_from_env()
            } else {
                None
            }
        });
    if let Err(reason) = verify_certificate_fingerprint(&bundle, expected_fingerprint.as_deref()) {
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

    // 移动端始终要求平台安全存储（Android Keystore / iOS Keychain）；桌面端仅发布
    // 构建迁移历史明文 PEM，dev 固定凭证包保留文件形态便于联调。
    let migrate_legacy =
        should_migrate_legacy_file(cfg!(desktop), cfg!(mobile), cfg!(debug_assertions));
    if migrate_legacy && public_config.is_some() {
        if loaded_from_keychain
            && let Some((cert_path, key_path)) = default_identity_paths()
            && let Err(e) = remove_plaintext_identity_files(&cert_path, &key_path).await
        {
            warn!(
                "client mTLS keychain identity active, but cleaning stale plaintext files failed: {}",
                e
            );
        } else if !loaded_from_keychain
            && let Some((cert_path, key_path)) = loaded_from_file.as_ref()
        {
            let store_service = service.clone();
            let store_account = account.clone();
            let store_bundle = bundle.clone();
            match tokio::task::spawn_blocking(move || {
                store_keychain_bundle(&store_service, &store_account, &store_bundle)
            })
            .await
            {
                Ok(Ok(fingerprint)) => {
                    match remove_plaintext_identity_files(cert_path, key_path).await {
                        Ok(()) => {
                            source = "system secure storage (migrated legacy PEM)";
                            info!(
                                "client mTLS legacy PEM migrated to system secure storage and source files removed (sha256={})",
                                fingerprint
                            );
                        }
                        Err(e) => error!(
                            "client mTLS migrated to system secure storage, but removing plaintext source files failed: {}",
                            e
                        ),
                    }
                }
                Ok(Err(e)) if cfg!(mobile) => {
                    error!(
                        "client mTLS disabled: mobile secure storage migration failed: {}",
                        e
                    );
                    clear_configured("");
                    return;
                }
                Ok(Err(e)) => warn!(
                    "client mTLS keychain migration failed, continuing with plaintext file fallback: {}",
                    e
                ),
                Err(e) if cfg!(mobile) => {
                    error!(
                        "client mTLS disabled: mobile secure storage migration task failed: {}",
                        e
                    );
                    clear_configured("");
                    return;
                }
                Err(e) => warn!(
                    "client mTLS keychain migration task failed, continuing with plaintext file fallback: {}",
                    e
                ),
            }
        }
    }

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

    let credential = public_config
        .as_ref()
        .map(|config| config.mtls.credential_id.as_str())
        .unwrap_or("legacy-dev");
    info!(
        "client mTLS enabled from {} (credential={}) for {} allowed host(s): {}",
        source,
        credential,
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

    #[test]
    fn public_config_drives_keychain_names_and_fingerprint_check() {
        let sha = "e".repeat(64);
        let raw = format!(
            r#"{{
              "schemaVersion": 1,
              "environment": "prod",
              "clientProofMode": "enforce",
              "mtls": {{
                "credentialId": "desktop.prod.macos",
                "certSha256": "{sha}",
                "allowedHosts": ["matrix.test"],
                "keychainService": "com.tjg.pc.client-mtls.prod",
                "keychainAccount": "desktop.prod.macos.account"
              }}
            }}"#
        );
        let config = client_mtls_public_config::parse_and_validate(&raw).expect("public config");
        assert_eq!(
            keychain_service(Some(&config)),
            "com.tjg.pc.client-mtls.prod"
        );
        assert_eq!(
            keychain_account(None, Some(&config)),
            "desktop.prod.macos.account"
        );
        assert_eq!(
            keychain_account(Some("explicit"), Some(&config)),
            "explicit"
        );

        let cert_der = b"unit-test-cert-der";
        let cert_b64 = base64::engine::general_purpose::STANDARD.encode(cert_der);
        let cert_pem =
            format!("-----BEGIN CERTIFICATE-----\n{cert_b64}\n-----END CERTIFICATE-----\n");
        let actual = cert_sha256_hex(cert_pem.as_bytes()).expect("fingerprint");
        assert!(verify_certificate_fingerprint(cert_pem.as_bytes(), Some(&actual)).is_ok());
        assert!(
            verify_certificate_fingerprint(cert_pem.as_bytes(), Some(&"0".repeat(64))).is_err()
        );
    }

    #[test]
    fn keychain_readback_verification_rejects_mismatch_and_tamper() {
        let cert_der = b"unit-test-cert-der";
        let cert_b64 = base64::engine::general_purpose::STANDARD.encode(cert_der);
        let cert_pem =
            format!("-----BEGIN CERTIFICATE-----\n{cert_b64}\n-----END CERTIFICATE-----\n");
        let bundle = cert_pem.as_bytes();
        let payload = encode_keychain_payload(bundle).expect("payload");

        assert!(verify_keychain_readback(bundle, &payload).is_ok());
        assert!(verify_keychain_readback(b"different-bundle", &payload).is_err());
        assert!(verify_keychain_readback(bundle, "garbage").is_err());
        let tampered = payload.replace("BEGIN CERTIFICATE", "BEGIN CERTIFICATF");
        assert!(verify_keychain_readback(bundle, &tampered).is_err());
    }

    #[tokio::test]
    async fn remove_plaintext_identity_files_deletes_both_and_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("tjg-mtls-cleanup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let cert = dir.join(CERT_FILE_NAME);
        let key = dir.join(KEY_FILE_NAME);
        std::fs::write(&cert, b"cert").expect("write cert");
        std::fs::write(&key, b"key").expect("write key");

        remove_plaintext_identity_files(&cert, &key)
            .await
            .expect("first cleanup");
        assert!(!cert.exists());
        assert!(!key.exists());
        remove_plaintext_identity_files(&cert, &key)
            .await
            .expect("idempotent cleanup");
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn legacy_file_migration_policy_covers_desktop_release_and_all_mobile() {
        assert!(!should_migrate_legacy_file(true, false, true));
        assert!(should_migrate_legacy_file(true, false, false));
        assert!(should_migrate_legacy_file(false, true, true));
        assert!(should_migrate_legacy_file(false, true, false));
    }

    #[tokio::test]
    async fn remove_plaintext_identity_files_reports_failure_but_removes_other_file() {
        let dir = std::env::temp_dir().join(format!("tjg-mtls-cleanup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let cert = dir.join(CERT_FILE_NAME);
        let key = dir.join(KEY_FILE_NAME);
        std::fs::write(&cert, b"cert").expect("write cert");
        std::fs::create_dir_all(&key).expect("key path as directory");

        let err = remove_plaintext_identity_files(&cert, &key)
            .await
            .expect_err("cleanup should report failure");
        assert!(err.contains("private key"));
        assert!(!cert.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
