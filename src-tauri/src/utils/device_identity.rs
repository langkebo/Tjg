//! 客户端设备身份（TJG-Client-Proof v1）的本地密钥管理。
//!
//! 每个安装实例在首次使用时生成一把 ES256（P-256）密钥对，私钥仅保存在
//! 系统安全存储（[`SecureStore`]），不经任何 IPC/日志返回前端；前端只拿到
//! 公开身份视图（`install_id` / `key_id` / 公钥 JWK）与按请求生成的 Proof 头。
//!
//! 协议契约见 `synapse-rust/docs/CLIENT_ACCESS_SECURITY_OPTIMIZATION_2026-12-27.md` §3.3。

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey, VerifyingKey};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tracing::{debug, warn};

use crate::utils::secure_store::SecureStore;

/// 安全存储中的设备身份键名。不加入 IPC secret 白名单，前端无法读取私钥。
const STORAGE_KEY: &str = "tjg-client-device-identity:v1";
/// 协议版本号。
const PROOF_VERSION: &str = "1";
/// 匿名路径（登录/注册/邮箱验证/管理员注册）使用的 Token 哈希占位符。
const ANONYMOUS_TOKEN_HASH: &str = "anonymous";

/// 暴露给前端的设备公开身份（不含任何私钥材料）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientDeviceIdentityView {
    pub install_id: String,
    pub key_id: String,
    /// base64url(无填充) 编码的规范化 P-256 公钥 JWK JSON。
    pub public_key: String,
    pub algorithm: String,
    pub proof_version: String,
}

/// 单次请求的 Proof 头集合（字段与 `signed_proof_headers` 组装规则一致）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientProofHeaders {
    pub proof_version: String,
    pub install_id: String,
    pub key_id: String,
    pub timestamp: String,
    pub nonce: String,
    pub token_hash: String,
    pub proof: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIdentity {
    version: u8,
    install_id: String,
    key_id: String,
    public_key: String,
    private_key: String,
}

struct LoadedIdentity {
    view: ClientDeviceIdentityView,
    signing_key: SigningKey,
}

static IDENTITY: Mutex<Option<LoadedIdentity>> = Mutex::new(None);

fn lock_identity() -> std::sync::MutexGuard<'static, Option<LoadedIdentity>> {
    IDENTITY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis() as i64)
}

fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// 生成规范化公钥 JWK（对象键按字典序排列，与后端 `canonical_json` 一致）。
fn canonical_public_jwk(verifying_key: &VerifyingKey) -> String {
    let point = verifying_key.to_sec1_point(false);
    let bytes = point.as_bytes();
    let x = URL_SAFE_NO_PAD.encode(&bytes[1..33]);
    let y = URL_SAFE_NO_PAD.encode(&bytes[33..65]);
    format!(r#"{{"crv":"P-256","kty":"EC","x":"{x}","y":"{y}"}}"#)
}

/// `key_id` = base64url(sha256(规范化 JWK) 前 16 字节)，无填充。
fn key_id_for_jwk(canonical_jwk: &str) -> String {
    let digest = Sha256::digest(canonical_jwk.as_bytes());
    URL_SAFE_NO_PAD.encode(&digest[..16])
}

fn generate_secret_scalar() -> Result<SigningKey, String> {
    let mut rng = rand::thread_rng();
    for _ in 0..8 {
        let mut bytes = [0u8; 32];
        rng.fill_bytes(&mut bytes);
        if let Ok(key) = SigningKey::from_slice(&bytes) {
            return Ok(key);
        }
    }
    Err("failed to generate a valid P-256 device key".to_string())
}

fn build_stored_identity(signing_key: &SigningKey) -> StoredIdentity {
    let public_key = canonical_public_jwk(signing_key.verifying_key());
    let key_id = key_id_for_jwk(&public_key);
    StoredIdentity {
        version: 1,
        install_id: uuid::Uuid::new_v4().to_string(),
        key_id,
        public_key,
        private_key: URL_SAFE_NO_PAD.encode(signing_key.to_bytes()),
    }
}

fn parse_stored_identity(stored: &StoredIdentity) -> Result<LoadedIdentity, String> {
    if stored.version != 1 {
        return Err(format!(
            "unsupported device identity version: {}",
            stored.version
        ));
    }
    let private_bytes = URL_SAFE_NO_PAD
        .decode(stored.private_key.trim_end_matches('='))
        .map_err(|_| "device private key is not base64url".to_string())?;
    let signing_key = SigningKey::from_slice(&private_bytes)
        .map_err(|_| "device private key is invalid".to_string())?;
    let public_key = canonical_public_jwk(signing_key.verifying_key());
    let key_id = key_id_for_jwk(&public_key);
    if public_key != stored.public_key || key_id != stored.key_id {
        return Err("stored device identity public key mismatch".to_string());
    }
    Ok(LoadedIdentity {
        view: ClientDeviceIdentityView {
            install_id: stored.install_id.clone(),
            key_id,
            public_key: URL_SAFE_NO_PAD.encode(public_key.as_bytes()),
            algorithm: "ES256".to_string(),
            proof_version: PROOF_VERSION.to_string(),
        },
        signing_key,
    })
}

fn persist_identity(stored: &StoredIdentity) -> Result<(), String> {
    let serialized =
        serde_json::to_string(stored).map_err(|e| format!("serialize device identity: {e}"))?;
    SecureStore::set(STORAGE_KEY, &serialized).map_err(|e| format!("persist device identity: {e}"))
}

fn load_identity() -> Result<LoadedIdentity, String> {
    match SecureStore::get(STORAGE_KEY).map_err(|e| format!("read device identity: {e}"))? {
        Some(raw) => match serde_json::from_str::<StoredIdentity>(&raw) {
            Ok(stored) => match parse_stored_identity(&stored) {
                Ok(identity) => {
                    debug!(
                        install_id = %identity.view.install_id,
                        key_id = %identity.view.key_id,
                        "loaded client device identity"
                    );
                    return Ok(identity);
                }
                Err(error) => {
                    warn!(%error, "stored client device identity is invalid, rotating identity");
                }
            },
            Err(error) => {
                warn!(%error, "stored client device identity is corrupted, rotating identity");
            }
        },
        None => {
            debug!("no client device identity stored, generating a new one");
        }
    }
    let signing_key = generate_secret_scalar()?;
    let stored = build_stored_identity(&signing_key);
    persist_identity(&stored)?;
    parse_stored_identity(&stored)
}

fn ensure_identity() -> Result<LoadedIdentity, String> {
    let mut guard = lock_identity();
    if let Some(identity) = guard.as_ref() {
        return Ok(LoadedIdentity {
            view: identity.view.clone(),
            signing_key: identity.signing_key.clone(),
        });
    }
    let identity = load_identity()?;
    let cloned = LoadedIdentity {
        view: identity.view.clone(),
        signing_key: identity.signing_key.clone(),
    };
    *guard = Some(identity);
    Ok(cloned)
}

/// 返回当前安装实例的公开设备身份。
pub fn public_identity() -> Result<ClientDeviceIdentityView, String> {
    ensure_identity().map(|identity| identity.view)
}

fn nonce_bytes() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn build_signed_proof(
    signing_key: &SigningKey,
    install_id: &str,
    key_id: &str,
    method: &str,
    path: &str,
    token_hash: &str,
    timestamp_ms: i64,
    nonce: &str,
) -> Result<String, String> {
    let method_upper = method.to_ascii_uppercase();
    let payload = serde_json::json!({
        "install_id": install_id,
        "key_id": key_id,
        "ts": timestamp_ms,
        "nonce": nonce,
        "method": method_upper,
        "path": path,
        "token_hash": token_hash,
    });
    let payload_bytes =
        serde_json::to_vec(&payload).map_err(|e| format!("serialize proof payload: {e}"))?;
    let payload_b64 = URL_SAFE_NO_PAD.encode(payload_bytes);
    let signing_input = format!(
        "v1\n{install_id}\n{key_id}\n{timestamp_ms}\n{nonce}\n{method_upper}\n{path}\n{token_hash}"
    );
    let signature: Signature = signing_key.sign(signing_input.as_bytes());
    let signature_b64 = URL_SAFE_NO_PAD.encode(signature.to_bytes());
    Ok(format!("v1.{payload_b64}.{signature_b64}"))
}

/// 为单次 HTTP 请求生成 TJG-Client-Proof v1 头集合。
///
/// - `method` / `path` 必须与即将发出的请求一致（`path` 含 query，不含 scheme/host）；
/// - `token` 为 Bearer access token 或 refresh token；`None`/空串表示匿名路径；
/// - `include_public_key` 在匿名路径首次绑定或需要声明公钥时置 `true`。
pub fn sign_proof(
    method: &str,
    path: &str,
    token: Option<&str>,
    include_public_key: bool,
) -> Result<ClientProofHeaders, String> {
    let method = method.trim();
    if method.is_empty() {
        return Err("method must not be empty".to_string());
    }
    let path = path.trim();
    if path.is_empty() || !path.starts_with('/') {
        return Err("path must start with '/'".to_string());
    }
    let identity = ensure_identity()?;
    let token_hash = match token {
        Some(value) if !value.is_empty() => sha256_hex(value),
        _ => ANONYMOUS_TOKEN_HASH.to_string(),
    };
    let timestamp_ms = now_ms();
    let nonce = nonce_bytes();
    let proof = build_signed_proof(
        &identity.signing_key,
        &identity.view.install_id,
        &identity.view.key_id,
        method,
        path,
        &token_hash,
        timestamp_ms,
        &nonce,
    )?;
    Ok(ClientProofHeaders {
        proof_version: PROOF_VERSION.to_string(),
        install_id: identity.view.install_id,
        key_id: identity.view.key_id,
        timestamp: timestamp_ms.to_string(),
        nonce,
        token_hash,
        proof,
        public_key: include_public_key.then_some(identity.view.public_key),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Verifier;

    fn fixed_signing_key() -> SigningKey {
        let digest = Sha256::digest(b"tjg-device-identity-test");
        let mut bytes = [0u8; 32];
        bytes.copy_from_slice(&digest);
        bytes[0] &= 0x7f;
        bytes[31] |= 1;
        SigningKey::from_slice(&bytes).expect("valid scalar")
    }

    #[test]
    fn canonical_jwk_is_sorted_and_key_id_matches_fingerprint() {
        let signing_key = fixed_signing_key();
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        assert!(jwk.starts_with(r#"{"crv":"P-256","kty":"EC","x":""#));
        let key_id = key_id_for_jwk(&jwk);
        assert_eq!(key_id.len(), 22);
        let digest = Sha256::digest(jwk.as_bytes());
        assert_eq!(key_id, URL_SAFE_NO_PAD.encode(&digest[..16]));
    }

    #[test]
    fn public_identity_view_encodes_canonical_jwk_as_base64url() {
        let signing_key = fixed_signing_key();
        let stored = build_stored_identity(&signing_key);
        let identity = parse_stored_identity(&stored).expect("valid stored identity");
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        assert_eq!(
            identity.view.public_key,
            URL_SAFE_NO_PAD.encode(jwk.as_bytes())
        );
        assert_eq!(identity.view.key_id, key_id_for_jwk(&jwk));
        let decoded = URL_SAFE_NO_PAD
            .decode(identity.view.public_key.as_bytes())
            .expect("base64url");
        assert_eq!(String::from_utf8(decoded).expect("utf8"), jwk);
    }

    #[test]
    fn signed_proof_verifies_with_public_key() {
        let signing_key = fixed_signing_key();
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        let key_id = key_id_for_jwk(&jwk);
        let install_id = "install-test";
        let token_hash = sha256_hex("access-token");
        let nonce = "nonce-1234567890abcdef";
        let proof = build_signed_proof(
            &signing_key,
            install_id,
            &key_id,
            "get",
            "/_matrix/client/v3/sync?timeout=30000",
            &token_hash,
            1_700_000_000_000,
            nonce,
        )
        .expect("build proof");

        let mut parts = proof.split('.');
        assert_eq!(parts.next(), Some("v1"));
        let payload_b64 = parts.next().expect("payload");
        let signature_b64 = parts.next().expect("signature");
        assert!(parts.next().is_none());

        let payload_bytes = URL_SAFE_NO_PAD.decode(payload_b64).expect("decode payload");
        let payload: serde_json::Value =
            serde_json::from_slice(&payload_bytes).expect("json payload");
        assert_eq!(payload["install_id"], install_id);
        assert_eq!(payload["key_id"], key_id);
        assert_eq!(payload["ts"], 1_700_000_000_000_i64);
        assert_eq!(payload["nonce"], nonce);
        assert_eq!(payload["method"], "GET");
        assert_eq!(payload["path"], "/_matrix/client/v3/sync?timeout=30000");
        assert_eq!(payload["token_hash"], token_hash);

        let signature_bytes = URL_SAFE_NO_PAD
            .decode(signature_b64)
            .expect("decode signature");
        assert_eq!(signature_bytes.len(), 64);
        let signature = Signature::from_slice(&signature_bytes).expect("signature encoding");
        let signing_input = format!(
            "v1\n{install_id}\n{key_id}\n1700000000000\n{nonce}\nGET\n/_matrix/client/v3/sync?timeout=30000\n{token_hash}"
        );
        signing_key
            .verifying_key()
            .verify(signing_input.as_bytes(), &signature)
            .expect("signature must verify");
    }

    #[test]
    fn sha256_hex_matches_standard_vector() {
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(ANONYMOUS_TOKEN_HASH, "anonymous");
    }
}
