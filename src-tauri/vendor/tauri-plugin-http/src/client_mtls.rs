//! 客户端 mTLS 身份注入（本地补丁）。
//!
//! 上游 `tauri-plugin-http` 每次 `fetch` 都自建 `reqwest::ClientBuilder`，没有注入
//! 客户端证书（`reqwest::Identity`）的入口。本文件为下游 Tjg 增加一个进程级配置：
//! 仅当目标 URL 命中显式允许的主机名单且为 https 时才附带客户端证书，并把重定向
//! 限制在同一名单内，避免证书被 3xx 重定向带到第三方主机。

use reqwest::Identity;
use std::sync::{OnceLock, RwLock};
use url::Url;

#[derive(Clone, Debug, PartialEq, Eq)]
struct AllowedHost {
    host: String,
    port: Option<u16>,
}

#[derive(Clone)]
pub(crate) struct ClientMtls {
    identity: Identity,
    allowed_hosts: Vec<AllowedHost>,
}

impl ClientMtls {
    pub(crate) fn allows(&self, url: &Url) -> bool {
        host_allowed_in(url, &self.allowed_hosts)
    }

    pub(crate) fn identity(&self) -> Identity {
        self.identity.clone()
    }
}

static MTLS: OnceLock<RwLock<Option<ClientMtls>>> = OnceLock::new();

fn cell() -> &'static RwLock<Option<ClientMtls>> {
    MTLS.get_or_init(|| RwLock::new(None))
}

/// 归一化单条主机名单：支持 `host`、`host:port` 或完整 URL（取其 host/port）。
/// 非法条目（空串、无法解析）返回 `None`。
fn normalize_host_entry(entry: &str) -> Option<AllowedHost> {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = if trimmed.contains("://") {
        Url::parse(trimmed).ok()?
    } else {
        Url::parse(&format!("https://{trimmed}")).ok()?
    };
    let host = parsed
        .host_str()?
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(&host)
        .to_string();
    if host.is_empty() {
        return None;
    }
    Some(AllowedHost {
        host,
        port: parsed.port(),
    })
}

fn host_allowed_in(url: &Url, allowed_hosts: &[AllowedHost]) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(&host);
    let port = url.port_or_known_default();
    allowed_hosts
        .iter()
        .any(|entry| entry.host == host && (entry.port.is_none() || entry.port == port))
}

/// 判断 `url` 是否命中的主机名单（仅 https 生效）。
///
/// 同时供下游 crate 的自建 reqwest 客户端复用，避免匹配规则双处实现漂移。
pub fn host_allowed(url: &Url, allowed_hosts: &[String]) -> bool {
    let normalized: Vec<AllowedHost> = allowed_hosts
        .iter()
        .filter_map(|entry| normalize_host_entry(entry))
        .collect();
    host_allowed_in(url, &normalized)
}

/// 设置进程级客户端 mTLS 身份与允许的主机名单。
///
/// 名单为空或全部非法时拒绝配置（返回错误），避免"配置了证书却对任意主机生效"。
pub fn set_client_mtls(identity: Identity, allowed_hosts: &[String]) -> Result<(), String> {
    let normalized: Vec<AllowedHost> = allowed_hosts
        .iter()
        .filter_map(|entry| normalize_host_entry(entry))
        .collect();
    if normalized.is_empty() {
        return Err("client mTLS host allowlist is empty".to_string());
    }
    let mut guard = cell()
        .write()
        .map_err(|_| "client mTLS state lock poisoned".to_string())?;
    *guard = Some(ClientMtls {
        identity,
        allowed_hosts: normalized,
    });
    Ok(())
}

/// 清除已配置的客户端 mTLS 身份（例如切换后端地址或证书被移除）。
pub fn clear_client_mtls() {
    if let Ok(mut guard) = cell().write() {
        *guard = None;
    }
}

pub(crate) fn for_url(url: &Url) -> Option<ClientMtls> {
    let guard = cell().read().ok()?;
    let config = guard.as_ref()?;
    if config.allows(url) {
        Some(config.clone())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_entries_match_exact_host_and_optional_port() {
        let hosts = vec![
            "matrix.test".to_string(),
            "api.example.com:8443".to_string(),
            "https://backend.example.org/base".to_string(),
        ];
        assert!(host_allowed(
            &Url::parse("https://matrix.test/").unwrap(),
            &hosts
        ));
        assert!(host_allowed(
            &Url::parse("https://api.example.com:8443/").unwrap(),
            &hosts
        ));
        assert!(!host_allowed(
            &Url::parse("https://api.example.com/").unwrap(),
            &hosts
        ));
        assert!(host_allowed(
            &Url::parse("https://backend.example.org/x").unwrap(),
            &hosts
        ));
    }

    #[test]
    fn plain_http_and_other_hosts_are_never_allowed() {
        let hosts = vec!["matrix.test".to_string()];
        assert!(!host_allowed(
            &Url::parse("http://matrix.test/").unwrap(),
            &hosts
        ));
        assert!(!host_allowed(
            &Url::parse("https://evil.test/").unwrap(),
            &hosts
        ));
        assert!(!host_allowed(
            &Url::parse("https://matrix.test.evil.test/").unwrap(),
            &hosts
        ));
        assert!(!host_allowed(
            &Url::parse("https://matrix.test/").unwrap(),
            &[]
        ));
    }

    #[test]
    fn empty_entries_are_ignored() {
        assert!(normalize_host_entry("").is_none());
        assert!(normalize_host_entry("   ").is_none());
        assert_eq!(
            normalize_host_entry("Matrix.TEST."),
            Some(AllowedHost {
                host: "matrix.test".to_string(),
                port: None
            })
        );
    }
}
