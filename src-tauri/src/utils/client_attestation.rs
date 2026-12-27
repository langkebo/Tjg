//! 客户端应用证明（`X-Tjg-Attestation`）采集与短期缓存。
//!
//! 契约见 `synapse-rust/docs/contracts/tjg-client-proof-v1.md` §2.2 / §7：
//! - 携带非空 `X-Tjg-Attestation` 时，Proof 签名原文追加第 9 行
//!   `sha256_hex(attestation.trim())`（小写 hex）；未携带时保持 8 行兼容；
//! - 服务端仅在 `require_attestation=true` 时要求该头，并按
//!   `sha256(install_id + "\n" + key_id + "\n" + attestation)` 做短期校验缓存
//!   （`attestation_cache_ttl_seconds`，默认 60s）。
//!
//! 采集策略：
//! - 移动端经 `tauri-plugin-hula` 调平台能力（Android Play Integrity / iOS DeviceCheck）；
//! - 桌面端无平台证明能力，直接返回 `None`（保持 8 行签名兼容）；
//! - 成功与失败都做进程内短期缓存，避免每个请求触发平台网络调用与告警风暴。

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tracing::warn;

/// 成功凭证的进程内缓存时长，略短于服务端默认校验缓存（60s），确保服务端缓存可命中。
const ATTESTATION_CACHE_TTL: Duration = Duration::from_secs(50);
/// 采集失败后的负缓存时长，避免不可用环境下每次请求都重复调用与告警。
const FAILURE_CACHE_TTL: Duration = Duration::from_secs(30);
/// 凭证长度上限（防止异常响应被放大进签名输入与请求头）。
const MAX_ATTESTATION_BYTES: usize = 16 * 1024;

struct CachedAttestation {
    value: Option<String>,
    expires_at: Instant,
}

static CACHE: Mutex<Option<CachedAttestation>> = Mutex::new(None);

/// 采集（或复用缓存的）平台应用证明凭证；不可用/失败时返回 `None`。
pub fn collect() -> Option<String> {
    if let Some(cached) = read_cache() {
        return cached;
    }
    let value = match collect_platform() {
        Ok(Some(raw)) => sanitize(raw),
        Ok(None) => None,
        Err(error) => {
            warn!("[CLIENT_ATTESTATION] platform attestation unavailable: {error}");
            None
        }
    };
    let ttl = if value.is_some() {
        ATTESTATION_CACHE_TTL
    } else {
        FAILURE_CACHE_TTL
    };
    write_cache(value.clone(), ttl);
    value
}

/// 去除首尾空白并校验长度；空串或超长视为不可用。
fn sanitize(raw: String) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() > MAX_ATTESTATION_BYTES {
        warn!("[CLIENT_ATTESTATION] platform attestation exceeds size limit, ignored");
        return None;
    }
    Some(trimmed.to_string())
}

fn read_cache() -> Option<Option<String>> {
    let guard = CACHE.lock().ok()?;
    let cached = guard.as_ref()?;
    if Instant::now() < cached.expires_at {
        Some(cached.value.clone())
    } else {
        None
    }
}

fn write_cache(value: Option<String>, ttl: Duration) {
    if let Ok(mut guard) = CACHE.lock() {
        *guard = Some(CachedAttestation {
            value,
            expires_at: Instant::now() + ttl,
        });
    }
}

/// 清空采集缓存（测试用）。
#[cfg(test)]
pub(crate) fn reset_cache() {
    if let Ok(mut guard) = CACHE.lock() {
        *guard = None;
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn collect_platform() -> Result<Option<String>, String> {
    crate::utils::mobile_client_attestation::collect().map(Some)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn collect_platform() -> Result<Option<String>, String> {
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_trims_and_rejects_empty_or_oversized_values() {
        assert_eq!(
            sanitize("  token-abc \n".to_string()),
            Some("token-abc".to_string())
        );
        assert_eq!(sanitize(String::new()), None);
        assert_eq!(sanitize("   \n\t ".to_string()), None);
        assert_eq!(sanitize("x".repeat(MAX_ATTESTATION_BYTES + 1)), None);
        assert_eq!(
            sanitize("x".repeat(MAX_ATTESTATION_BYTES)),
            Some("x".repeat(MAX_ATTESTATION_BYTES))
        );
    }

    #[test]
    fn collect_is_none_on_platforms_without_attestation_provider() {
        reset_cache();
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        assert_eq!(collect(), None);
        reset_cache();
    }

    #[test]
    fn cache_reuses_value_until_expiry() {
        reset_cache();
        write_cache(Some("cached-token".to_string()), Duration::from_secs(60));
        assert_eq!(collect(), Some("cached-token".to_string()));
        write_cache(Some("expired-token".to_string()), Duration::ZERO);
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        assert_eq!(collect(), None);
        reset_cache();
    }
}
