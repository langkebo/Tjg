//! Build-time public client access configuration (`public-config.json`).
//!
//! Only public data is allowed in this file (homeserver URLs, credential id,
//! certificate SHA-256, allowed hosts and keychain names). Never store private
//! keys, tokens or passwords here.

use std::path::{Path, PathBuf};

use serde::Deserialize;

pub const PUBLIC_CONFIG_FILE_NAME: &str = "public-config.json";
pub const KEYCHAIN_SERVICE_DEFAULT: &str = "com.tjg.pc.client-mtls";
pub const SUPPORTED_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClientPublicConfig {
    pub schema_version: u32,
    pub environment: String,
    #[serde(default)]
    pub homeserver_url: Option<String>,
    #[serde(default)]
    pub identity_server_url: Option<String>,
    #[serde(default)]
    pub client_proof_mode: Option<String>,
    pub mtls: ClientMtlsPublicConfig,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClientMtlsPublicConfig {
    pub credential_id: String,
    pub cert_sha256: String,
    #[serde(default)]
    pub allowed_hosts: Vec<String>,
    #[serde(default)]
    pub keychain_service: Option<String>,
    #[serde(default)]
    pub keychain_account: Option<String>,
}

impl ClientPublicConfig {
    pub fn keychain_service(&self) -> String {
        self.mtls
            .keychain_service
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(KEYCHAIN_SERVICE_DEFAULT)
            .to_string()
    }

    pub fn keychain_account(&self) -> String {
        self.mtls
            .keychain_account
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(self.mtls.credential_id.as_str())
            .to_string()
    }
}

fn normalize_fingerprint(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ':')
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn validate_host(entry: &str) -> Option<String> {
    let trimmed = entry.trim().trim_end_matches('.').to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('@')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some(trimmed)
}

/// Parse and validate a public config document. Returned values are normalized.
pub fn parse_and_validate(raw: &str) -> Result<ClientPublicConfig, String> {
    let mut config: ClientPublicConfig =
        serde_json::from_str(raw).map_err(|e| format!("invalid public-config.json: {e}"))?;

    if config.schema_version != SUPPORTED_SCHEMA_VERSION {
        return Err(format!(
            "unsupported public-config.json schemaVersion: {}",
            config.schema_version
        ));
    }
    config.environment = config.environment.trim().to_ascii_lowercase();
    if config.environment.is_empty() {
        return Err("public-config.json environment must not be empty".to_string());
    }
    if let Some(mode) = config.client_proof_mode.as_mut() {
        *mode = mode.trim().to_ascii_lowercase();
        if !matches!(mode.as_str(), "off" | "audit" | "enforce") {
            return Err(format!("invalid clientProofMode: {mode}"));
        }
        if config.environment == "prod" && mode != "enforce" {
            return Err("prod public-config.json requires clientProofMode=enforce".to_string());
        }
    }

    config.mtls.credential_id = config.mtls.credential_id.trim().to_string();
    if config.mtls.credential_id.is_empty()
        || config
            .mtls
            .credential_id
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("public-config.json mtls.credentialId is invalid".to_string());
    }

    let fingerprint = normalize_fingerprint(&config.mtls.cert_sha256);
    if fingerprint.len() != 64 || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(
            "public-config.json mtls.certSha256 must be a 64-character hex SHA-256".to_string(),
        );
    }
    config.mtls.cert_sha256 = fingerprint;

    let mut hosts: Vec<String> = Vec::new();
    for entry in &config.mtls.allowed_hosts {
        let Some(host) = validate_host(entry) else {
            return Err(format!(
                "public-config.json mtls.allowedHosts contains invalid host: {entry:?}"
            ));
        };
        if !hosts.contains(&host) {
            hosts.push(host);
        }
    }
    if hosts.is_empty() {
        return Err("public-config.json mtls.allowedHosts must not be empty".to_string());
    }
    config.mtls.allowed_hosts = hosts;

    if let Some(service) = config.mtls.keychain_service.as_mut() {
        *service = service.trim().to_string();
    }
    if let Some(account) = config.mtls.keychain_account.as_mut() {
        *account = account.trim().to_string();
    }
    Ok(config)
}

pub fn load_from_path(path: &Path) -> Result<ClientPublicConfig, String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    parse_and_validate(&raw).map_err(|e| format!("{}: {e}", path.display()))
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub fn candidate_public_config_paths(
    app_data_dir: Option<&Path>,
    resource_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = app_data_dir {
        candidates.push(dir.join("client-mtls").join(PUBLIC_CONFIG_FILE_NAME));
    }
    if let Some(dir) = resource_dir {
        candidates.push(dir.join("resources").join(PUBLIC_CONFIG_FILE_NAME));
        candidates.push(dir.join(PUBLIC_CONFIG_FILE_NAME));
    }
    candidates
}

/// Load `public-config.json`.
///
/// `TJG_CLIENT_MTLS_PUBLIC_CONFIG` path override is only honored in debug/dev
/// builds; release builds always use bundled resources or app data.
pub fn load_configured(
    env_path: Option<String>,
    allow_env_path: bool,
    app_data_dir: Option<&Path>,
    resource_dir: Option<&Path>,
) -> Result<Option<(PathBuf, ClientPublicConfig)>, String> {
    if allow_env_path && let Some(path) = non_empty(env_path) {
        let path = PathBuf::from(path);
        let config = load_from_path(&path)?;
        return Ok(Some((path, config)));
    }
    for path in candidate_public_config_paths(app_data_dir, resource_dir) {
        if path.is_file() {
            let config = load_from_path(&path)?;
            return Ok(Some((path, config)));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str = r#"{
      "schemaVersion": 1,
      "environment": "prod",
      "homeserverUrl": "https://matrix.test",
      "identityServerUrl": "https://matrix.test",
      "clientProofMode": "enforce",
      "mtls": {
        "credentialId": "desktop.prod.macos",
        "certSha256": "AA:bb:01:ff",
        "allowedHosts": ["Matrix.Test", "matrix.test", "matrix.test:8443"],
        "keychainService": "com.tjg.pc.client-mtls",
        "keychainAccount": "desktop.prod.macos"
      }
    }"#;

    fn valid_with_sha(sha: &str) -> String {
        VALID.replace("AA:bb:01:ff", sha)
    }

    #[test]
    fn validates_and_normalizes_public_config() {
        let sha = "a".repeat(64);
        let config = parse_and_validate(&valid_with_sha(&sha)).expect("valid config");
        assert_eq!(config.environment, "prod");
        assert_eq!(config.mtls.cert_sha256, sha);
        assert_eq!(
            config.mtls.allowed_hosts,
            vec!["matrix.test".to_string(), "matrix.test:8443".to_string()]
        );
        assert_eq!(config.keychain_service(), "com.tjg.pc.client-mtls");
        assert_eq!(config.keychain_account(), "desktop.prod.macos");
    }

    #[test]
    fn keychain_defaults_fall_back_to_service_and_credential_id() {
        let sha = "b".repeat(64);
        let raw = format!(
            r#"{{
              "schemaVersion": 1,
              "environment": "dev-local",
              "clientProofMode": "audit",
              "mtls": {{
                "credentialId": "desktop.dev.macos",
                "certSha256": "{sha}",
                "allowedHosts": ["127.0.0.1:8008"]
              }}
            }}"#
        );
        let config = parse_and_validate(&raw).expect("valid dev config");
        assert_eq!(config.keychain_service(), KEYCHAIN_SERVICE_DEFAULT);
        assert_eq!(config.keychain_account(), "desktop.dev.macos");
    }

    #[test]
    fn rejects_invalid_or_unsafe_public_config() {
        let sha = "c".repeat(64);
        let missing_sha = valid_with_sha("not-a-sha256");
        assert!(parse_and_validate(&missing_sha).is_err());
        assert!(parse_and_validate(&valid_with_sha(&"c".repeat(63))).is_err());

        let prod_audit = valid_with_sha(&sha).replace("\"enforce\"", "\"audit\"");
        assert!(parse_and_validate(&prod_audit).is_err());

        let bad_host = valid_with_sha(&sha).replace("Matrix.Test", "https://matrix.test/path");
        assert!(parse_and_validate(&bad_host).is_err());

        let empty_hosts = valid_with_sha(&sha).replace(
            r#"["Matrix.Test", "matrix.test", "matrix.test:8443"]"#,
            "[]",
        );
        assert!(parse_and_validate(&empty_hosts).is_err());

        let unsupported =
            valid_with_sha(&sha).replace("\"schemaVersion\": 1", "\"schemaVersion\": 2");
        assert!(parse_and_validate(&unsupported).is_err());
    }

    #[test]
    fn candidate_paths_prefer_app_data_then_resources() {
        let app = PathBuf::from("/app/data");
        let resource = PathBuf::from("/app/Resources");
        assert_eq!(
            candidate_public_config_paths(Some(&app), Some(&resource)),
            vec![
                app.join("client-mtls").join(PUBLIC_CONFIG_FILE_NAME),
                resource.join("resources").join(PUBLIC_CONFIG_FILE_NAME),
                resource.join(PUBLIC_CONFIG_FILE_NAME),
            ]
        );
    }

    #[test]
    fn env_path_override_only_honored_when_allowed() {
        let dir = std::env::temp_dir().join(format!(
            "tjg-public-config-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join(PUBLIC_CONFIG_FILE_NAME);
        let sha = "d".repeat(64);
        std::fs::write(&path, valid_with_sha(&sha)).expect("write config");

        let allowed = load_configured(Some(path.display().to_string()), true, None, None)
            .expect("load allowed")
            .expect("config");
        assert_eq!(allowed.1.mtls.cert_sha256, sha);

        let ignored = load_configured(Some(path.display().to_string()), false, None, None)
            .expect("load ignored");
        assert!(ignored.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
