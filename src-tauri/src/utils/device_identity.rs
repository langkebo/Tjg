//! 客户端设备身份（TJG-Client-Proof v1）的本地密钥管理。
//!
//! 每个安装实例在首次使用时生成一把 ES256（P-256）密钥对。移动端（Android / iOS）
//! 优先使用硬件绑定的不可导出密钥（Android Keystore / iOS Secure Enclave），私钥不
//! 离开系统密钥库；桌面端与硬件不可用的场景使用软件密钥并保存在 [`SecureStore`]。
//! 无论哪种后端，私钥都不经任何 IPC/日志返回前端；前端只拿到公开身份视图
//! （`install_id` / `key_id` / 公钥 JWK）与按请求生成的 Proof 头。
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
use tracing::{debug, info, warn};

use crate::utils::client_attestation;
#[cfg(any(target_os = "android", target_os = "ios"))]
use crate::utils::mobile_identity_key;
use crate::utils::secure_store::SecureStore;

/// 安全存储中的设备身份键名。不加入 IPC secret 白名单，前端无法读取私钥。
const STORAGE_KEY: &str = "tjg-client-device-identity:v1";
/// 协议版本号。
const PROOF_VERSION: &str = "1";
/// 匿名路径（登录/注册/邮箱验证/管理员注册）使用的 Token 哈希占位符。
const ANONYMOUS_TOKEN_HASH: &str = "anonymous";
/// 当前持久化的设备身份元数据版本（v1 仅含软件私钥，v2 区分软件/硬件后端）。
const IDENTITY_VERSION: u8 = 2;
const BACKING_SOFTWARE: &str = "software";
const BACKING_HARDWARE: &str = "hardware";
const P256_COORDINATE_BYTES: usize = 32;
const P256_UNCOMPRESSED_POINT_BYTES: usize = 65;
const UNCOMPRESSED_POINT_TAG: u8 = 0x04;
const SIGNATURE_BYTES: usize = 64;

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
    /// 私钥保管后端：`hardware`（移动端 Keystore/Secure Enclave）或 `software`。
    pub backing: String,
    /// 移动端本应使用硬件密钥却回退到软件密钥时为 true，用于前端降级告警。
    pub degraded: bool,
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
    /// `X-Tjg-Attestation`（平台应用证明凭证；桌面端或不可用时缺省）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attestation: Option<String>,
}

impl ClientProofHeaders {
    /// 转为 HTTP 头键值对，名称/顺序与前端 `CLIENT_PROOF_HEADER_NAMES` 一致。
    ///
    /// 供 Rust 侧直连 Matrix/Synapse 端点的请求（例如管理员状态校验）附加 Proof，
    /// 避免这类请求在 `app_only` 模式下被中间件拒绝。
    pub fn to_http_headers(&self) -> Vec<(&'static str, String)> {
        let mut entries = vec![
            ("X-Tjg-Proof-Version", self.proof_version.clone()),
            ("X-Tjg-Install-Id", self.install_id.clone()),
            ("X-Tjg-Key-Id", self.key_id.clone()),
            ("X-Tjg-Timestamp", self.timestamp.clone()),
            ("X-Tjg-Nonce", self.nonce.clone()),
            ("X-Tjg-Token-Hash", self.token_hash.clone()),
            ("X-Tjg-Proof", self.proof.clone()),
        ];
        if let Some(public_key) = self
            .public_key
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            entries.push(("X-Tjg-Public-Key", public_key.to_string()));
        }
        if let Some(attestation) = self
            .attestation
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            entries.push(("X-Tjg-Attestation", attestation.to_string()));
        }
        entries
    }
}

/// 持久化的设备身份元数据。
///
/// - 软件后端：`private_key` 存在，`backing` 为 `software`（或旧版 v1 缺省）；
/// - 硬件后端：`private_key` 缺省，`backing` 为 `hardware`，私钥只存在于系统密钥库。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIdentity {
    version: u8,
    install_id: String,
    key_id: String,
    /// 规范化的 P-256 公钥 JWK JSON（明文，非 base64url 包装）。
    public_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    private_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    backing: Option<String>,
}

/// 私钥持有方式抽象：软件密钥留在内存缓存；硬件密钥只保留“平台密钥”标记，
/// 每次签名经本地插件调用 Android Keystore / iOS Secure Enclave。
#[derive(Clone)]
enum IdentitySigner {
    Software(SigningKey),
    #[cfg(any(target_os = "android", target_os = "ios"))]
    Platform,
}

impl IdentitySigner {
    fn sign(&self, input: &[u8]) -> Result<Vec<u8>, String> {
        match self {
            IdentitySigner::Software(signing_key) => {
                let signature: Signature = signing_key.sign(input);
                Ok(signature.to_bytes().to_vec())
            }
            #[cfg(any(target_os = "android", target_os = "ios"))]
            IdentitySigner::Platform => {
                let der = mobile_identity_key::sign(input)?;
                der_to_fixed_ecdsa_signature(&der)
            }
        }
    }

    fn backing_label(&self) -> &'static str {
        match self {
            IdentitySigner::Software(_) => BACKING_SOFTWARE,
            #[cfg(any(target_os = "android", target_os = "ios"))]
            IdentitySigner::Platform => BACKING_HARDWARE,
        }
    }
}

#[derive(Clone)]
struct LoadedIdentity {
    view: ClientDeviceIdentityView,
    signer: IdentitySigner,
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

/// 由 65 字节未压缩 P-256 公钥点生成规范化公钥 JWK（对象键按字典序排列）。
fn canonical_public_jwk_from_point(point: &[u8]) -> Result<String, String> {
    if point.len() != P256_UNCOMPRESSED_POINT_BYTES || point[0] != UNCOMPRESSED_POINT_TAG {
        return Err("public key must be an uncompressed P-256 point".to_string());
    }
    let x = URL_SAFE_NO_PAD.encode(&point[1..1 + P256_COORDINATE_BYTES]);
    let y = URL_SAFE_NO_PAD.encode(&point[1 + P256_COORDINATE_BYTES..]);
    Ok(format!(
        r#"{{"crv":"P-256","kty":"EC","x":"{x}","y":"{y}"}}"#
    ))
}

/// 生成规范化公钥 JWK（对象键按字典序排列，与后端 `canonical_json` 一致）。
fn canonical_public_jwk(verifying_key: &VerifyingKey) -> String {
    let point = verifying_key.to_sec1_point(false);
    canonical_public_jwk_from_point(point.as_bytes())
        .expect("uncompressed P-256 point is always 65 bytes")
}

/// `key_id` = base64url(sha256(规范化 JWK) 前 16 字节)，无填充。
fn key_id_for_jwk(canonical_jwk: &str) -> String {
    let digest = Sha256::digest(canonical_jwk.as_bytes());
    URL_SAFE_NO_PAD.encode(&digest[..16])
}

/// 解析公钥 JWK 并校验其为合法的 P-256 曲线点。
fn parse_public_jwk(jwk: &str) -> Result<VerifyingKey, String> {
    let value: serde_json::Value =
        serde_json::from_str(jwk).map_err(|_| "device public key is not valid JSON".to_string())?;
    let object = value
        .as_object()
        .ok_or_else(|| "device public key JWK must be an object".to_string())?;
    if object.get("kty").and_then(|v| v.as_str()) != Some("EC")
        || object.get("crv").and_then(|v| v.as_str()) != Some("P-256")
    {
        return Err("device public key must be an EC P-256 JWK".to_string());
    }
    let x = object
        .get("x")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "device public key missing x".to_string())?;
    let y = object
        .get("y")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "device public key missing y".to_string())?;
    let x_bytes = URL_SAFE_NO_PAD
        .decode(x.trim_end_matches('='))
        .map_err(|_| "device public key x is not base64url".to_string())?;
    let y_bytes = URL_SAFE_NO_PAD
        .decode(y.trim_end_matches('='))
        .map_err(|_| "device public key y is not base64url".to_string())?;
    if x_bytes.len() != P256_COORDINATE_BYTES || y_bytes.len() != P256_COORDINATE_BYTES {
        return Err("device public key coordinates must be 32 bytes".to_string());
    }
    let mut point = [0u8; P256_UNCOMPRESSED_POINT_BYTES];
    point[0] = UNCOMPRESSED_POINT_TAG;
    point[1..1 + P256_COORDINATE_BYTES].copy_from_slice(&x_bytes);
    point[1 + P256_COORDINATE_BYTES..].copy_from_slice(&y_bytes);
    VerifyingKey::from_sec1_bytes(&point)
        .map_err(|_| "device public key is not a valid P-256 point".to_string())
}

/// 校验并返回规范化公钥 JWK（非规范格式或非法曲线点直接拒绝）。
fn canonicalize_public_jwk(jwk: &str) -> Result<String, String> {
    let verifying_key = parse_public_jwk(jwk)?;
    let canonical = canonical_public_jwk(&verifying_key);
    if canonical != jwk {
        return Err("device public key is not canonical".to_string());
    }
    Ok(canonical)
}

fn build_view(
    install_id: &str,
    key_id: String,
    canonical_jwk: &str,
    backing: &str,
) -> ClientDeviceIdentityView {
    let degraded =
        backing == BACKING_SOFTWARE && cfg!(any(target_os = "android", target_os = "ios"));
    ClientDeviceIdentityView {
        install_id: install_id.to_string(),
        key_id,
        public_key: URL_SAFE_NO_PAD.encode(canonical_jwk.as_bytes()),
        algorithm: "ES256".to_string(),
        proof_version: PROOF_VERSION.to_string(),
        backing: backing.to_string(),
        degraded,
    }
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
        version: IDENTITY_VERSION,
        install_id: uuid::Uuid::new_v4().to_string(),
        key_id,
        public_key,
        private_key: Some(URL_SAFE_NO_PAD.encode(signing_key.to_bytes())),
        backing: Some(BACKING_SOFTWARE.to_string()),
    }
}

fn parse_software_identity(stored: &StoredIdentity) -> Result<LoadedIdentity, String> {
    let private_key = stored
        .private_key
        .as_deref()
        .ok_or_else(|| "software device identity is missing private key".to_string())?;
    let private_bytes = URL_SAFE_NO_PAD
        .decode(private_key.trim_end_matches('='))
        .map_err(|_| "device private key is not base64url".to_string())?;
    let signing_key = SigningKey::from_slice(&private_bytes)
        .map_err(|_| "device private key is invalid".to_string())?;
    let public_key = canonical_public_jwk(signing_key.verifying_key());
    let key_id = key_id_for_jwk(&public_key);
    if public_key != stored.public_key || key_id != stored.key_id {
        return Err("stored device identity public key mismatch".to_string());
    }
    Ok(LoadedIdentity {
        view: build_view(&stored.install_id, key_id, &public_key, BACKING_SOFTWARE),
        signer: IdentitySigner::Software(signing_key),
    })
}

/// 校验硬件后端元数据：公钥必须是规范化且在曲线上的 P-256 JWK，`key_id` 与公钥一致。
fn validate_hardware_metadata(stored: &StoredIdentity) -> Result<(String, String), String> {
    let canonical = canonicalize_public_jwk(&stored.public_key)?;
    let key_id = key_id_for_jwk(&canonical);
    if key_id != stored.key_id {
        return Err("stored hardware device identity key id mismatch".to_string());
    }
    Ok((canonical, key_id))
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn parse_hardware_identity(stored: &StoredIdentity) -> Result<LoadedIdentity, String> {
    let (canonical, key_id) = validate_hardware_metadata(stored)?;
    let (platform_jwk, platform_key_id) = ensure_platform_key()?;
    if platform_jwk != canonical || platform_key_id != key_id {
        return Err("platform device identity key does not match stored metadata".to_string());
    }
    Ok(LoadedIdentity {
        view: build_view(&stored.install_id, key_id, &canonical, BACKING_HARDWARE),
        signer: IdentitySigner::Platform,
    })
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn parse_hardware_identity(stored: &StoredIdentity) -> Result<LoadedIdentity, String> {
    validate_hardware_metadata(stored)?;
    Err("hardware-backed device identity is not supported on this platform".to_string())
}

fn parse_stored_identity(stored: &StoredIdentity) -> Result<LoadedIdentity, String> {
    if stored.version != 1 && stored.version != IDENTITY_VERSION {
        return Err(format!(
            "unsupported device identity version: {}",
            stored.version
        ));
    }
    match (stored.backing.as_deref(), stored.private_key.as_deref()) {
        (None | Some(BACKING_SOFTWARE), Some(_)) => parse_software_identity(stored),
        (Some(BACKING_HARDWARE), None) if stored.version == IDENTITY_VERSION => {
            parse_hardware_identity(stored)
        }
        _ => Err("stored device identity backing is invalid".to_string()),
    }
}

fn persist_identity(stored: &StoredIdentity) -> Result<(), String> {
    let serialized =
        serde_json::to_string(stored).map_err(|e| format!("serialize device identity: {e}"))?;
    SecureStore::set(STORAGE_KEY, &serialized).map_err(|e| format!("persist device identity: {e}"))
}

/// 向移动端原生插件获取/生成硬件绑定密钥，返回（规范化 JWK, key_id）。
#[cfg(any(target_os = "android", target_os = "ios"))]
fn ensure_platform_key() -> Result<(String, String), String> {
    let point = mobile_identity_key::ensure_key()?;
    let jwk = canonical_public_jwk_from_point(&point)?;
    let key_id = key_id_for_jwk(&jwk);
    Ok((jwk, key_id))
}

/// 用硬件密钥做一次签名自检，确保 DER 签名可被对应公钥验证。
#[cfg(any(target_os = "android", target_os = "ios"))]
fn probe_platform_signature(jwk: &str) -> Result<(), String> {
    use p256::ecdsa::signature::Verifier;
    let verifying_key = parse_public_jwk(jwk)?;
    let probe = b"tjg-client-device-identity-self-check";
    let der = mobile_identity_key::sign(probe)?;
    let raw = der_to_fixed_ecdsa_signature(&der)?;
    let signature = Signature::from_slice(&raw)
        .map_err(|_| "platform device identity signature encoding invalid".to_string())?;
    verifying_key
        .verify(probe, &signature)
        .map_err(|_| "platform device identity signature verification failed".to_string())
}

fn generate_and_persist_identity() -> Result<LoadedIdentity, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        match ensure_platform_key() {
            Ok((jwk, key_id)) => match probe_platform_signature(&jwk) {
                Ok(()) => {
                    let stored = StoredIdentity {
                        version: IDENTITY_VERSION,
                        install_id: uuid::Uuid::new_v4().to_string(),
                        key_id,
                        public_key: jwk,
                        private_key: None,
                        backing: Some(BACKING_HARDWARE.to_string()),
                    };
                    persist_identity(&stored)?;
                    info!("generated hardware-backed client device identity");
                    return parse_stored_identity(&stored);
                }
                Err(error) => {
                    warn!(
                        %error,
                        "platform hardware device identity key failed self-check, falling back to software key"
                    );
                }
            },
            Err(error) => {
                warn!(
                    %error,
                    "platform hardware device identity key unavailable, falling back to software key"
                );
            }
        }
    }
    let signing_key = generate_secret_scalar()?;
    let stored = build_stored_identity(&signing_key);
    persist_identity(&stored)?;
    info!("generated software-backed client device identity");
    parse_stored_identity(&stored)
}

fn load_identity() -> Result<LoadedIdentity, String> {
    match SecureStore::get(STORAGE_KEY).map_err(|e| format!("read device identity: {e}"))? {
        Some(raw) => match serde_json::from_str::<StoredIdentity>(&raw) {
            Ok(stored) => match parse_stored_identity(&stored) {
                Ok(identity) => {
                    debug!(
                        install_id = %identity.view.install_id,
                        key_id = %identity.view.key_id,
                        backing = identity.signer.backing_label(),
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
    generate_and_persist_identity()
}

fn ensure_identity() -> Result<LoadedIdentity, String> {
    let mut guard = lock_identity();
    if let Some(identity) = guard.as_ref() {
        return Ok(identity.clone());
    }
    let identity = load_identity()?;
    *guard = Some(identity.clone());
    Ok(identity)
}

/// 返回当前安装实例的公开设备身份。
pub fn public_identity() -> Result<ClientDeviceIdentityView, String> {
    ensure_identity().map(|identity| identity.view)
}

/// 清除本机设备身份（安全存储元数据 + 移动端硬件密钥）并立即生成新的身份。
///
/// 仅在服务端返回 `M_CLIENT_REVOKED` 且本地会话已清理后调用；新 `install_id`/`key_id`
/// 会以新的安装记录重新绑定，避免被吊销的旧密钥导致持续 `403`。
pub fn reset_device_identity() -> Result<ClientDeviceIdentityView, String> {
    {
        let mut guard = lock_identity();
        *guard = None;
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    mobile_identity_key::delete_key()?;
    SecureStore::delete(STORAGE_KEY).map_err(|e| format!("delete device identity: {e}"))?;
    info!("reset client device identity after server revocation");
    public_identity()
}

fn nonce_bytes() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// 解析 DER 编码的 ECDSA-SHA256 签名并转为固定 64 字节 `r || s`（JWS 风格）。
#[cfg(any(target_os = "android", target_os = "ios", test))]
fn der_to_fixed_ecdsa_signature(der: &[u8]) -> Result<Vec<u8>, String> {
    let (tag, sequence, end) = read_der_tlv(der, 0)?;
    if tag != 0x30 {
        return Err("ECDSA signature is not a DER sequence".to_string());
    }
    if end != der.len() {
        return Err("trailing bytes after DER signature".to_string());
    }
    let (r_tag, r_bytes, r_end) = read_der_tlv(sequence, 0)?;
    if r_tag != 0x02 {
        return Err("ECDSA signature r is not a DER integer".to_string());
    }
    let (s_tag, s_bytes, s_end) = read_der_tlv(sequence, r_end)?;
    if s_tag != 0x02 {
        return Err("ECDSA signature s is not a DER integer".to_string());
    }
    if s_end != sequence.len() {
        return Err("trailing bytes after ECDSA signature integers".to_string());
    }
    let r = decode_der_integer(r_bytes)?;
    let s = decode_der_integer(s_bytes)?;
    let mut raw = Vec::with_capacity(SIGNATURE_BYTES);
    raw.extend_from_slice(&r);
    raw.extend_from_slice(&s);
    Ok(raw)
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn read_der_tlv(input: &[u8], offset: usize) -> Result<(u8, &[u8], usize), String> {
    if offset + 2 > input.len() {
        return Err("truncated DER header".to_string());
    }
    let tag = input[offset];
    let first_len = input[offset + 1];
    let (len, header_len) = if first_len & 0x80 == 0 {
        (usize::from(first_len), 2usize)
    } else {
        let count = usize::from(first_len & 0x7f);
        if count == 0 || count > 2 || offset + 2 + count > input.len() {
            return Err("invalid DER length".to_string());
        }
        let mut len = 0usize;
        for index in 0..count {
            len = (len << 8) | usize::from(input[offset + 2 + index]);
        }
        (len, 2 + count)
    };
    let start = offset + header_len;
    let end = start
        .checked_add(len)
        .ok_or_else(|| "invalid DER length".to_string())?;
    if end > input.len() {
        return Err("truncated DER value".to_string());
    }
    Ok((tag, &input[start..end], end))
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn decode_der_integer(raw: &[u8]) -> Result<[u8; P256_COORDINATE_BYTES], String> {
    if raw.is_empty() {
        return Err("empty DER integer".to_string());
    }
    if raw[0] & 0x80 != 0 {
        return Err("negative DER integer".to_string());
    }
    if raw.len() > 1 && raw[0] == 0x00 && raw[1] & 0x80 == 0 {
        return Err("non-minimal DER integer".to_string());
    }
    let bytes = if raw.len() > 1 && raw[0] == 0x00 {
        &raw[1..]
    } else {
        raw
    };
    if bytes.len() > P256_COORDINATE_BYTES {
        return Err("ECDSA scalar exceeds 32 bytes".to_string());
    }
    let mut out = [0u8; P256_COORDINATE_BYTES];
    out[P256_COORDINATE_BYTES - bytes.len()..].copy_from_slice(bytes);
    Ok(out)
}

#[allow(
    clippy::too_many_arguments,
    reason = "proof fields map one-to-one with TJG-Client-Proof v1 protocol inputs; splitting into a struct adds call-site boilerplate"
)]
fn build_signed_proof(
    signer: &IdentitySigner,
    install_id: &str,
    key_id: &str,
    method: &str,
    path: &str,
    token_hash: &str,
    timestamp_ms: i64,
    nonce: &str,
    attestation: Option<&str>,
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
    let mut signing_input = format!(
        "v1\n{install_id}\n{key_id}\n{timestamp_ms}\n{nonce}\n{method_upper}\n{path}\n{token_hash}"
    );
    // 契约：携带非空 X-Tjg-Attestation 时追加第 9 行 sha256_hex(attestation.trim())；未携带保持 8 行兼容。
    if let Some(attestation) = attestation.map(str::trim).filter(|value| !value.is_empty()) {
        signing_input.push('\n');
        signing_input.push_str(&sha256_hex(attestation));
    }
    let signature_bytes = signer.sign(signing_input.as_bytes())?;
    if signature_bytes.len() != SIGNATURE_BYTES {
        return Err("device signature must be 64 bytes".to_string());
    }
    let signature_b64 = URL_SAFE_NO_PAD.encode(&signature_bytes);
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
    sign_proof_with_timestamp(method, path, token, include_public_key, None)
}

/// 使用可选的客户端校准时间戳（毫秒）生成 Proof；`None` 时使用本机当前时间。
pub fn sign_proof_with_timestamp(
    method: &str,
    path: &str,
    token: Option<&str>,
    include_public_key: bool,
    timestamp_ms: Option<i64>,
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
    let timestamp_ms = timestamp_ms
        .filter(|value| *value > 0)
        .unwrap_or_else(now_ms);
    let nonce = nonce_bytes();
    let attestation = client_attestation::collect();
    let proof = build_signed_proof(
        &identity.signer,
        &identity.view.install_id,
        &identity.view.key_id,
        method,
        path,
        &token_hash,
        timestamp_ms,
        &nonce,
        attestation.as_deref(),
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
        attestation,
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

    fn jwk_coordinates(signing_key: &SigningKey) -> (String, String) {
        let point = signing_key.verifying_key().to_sec1_point(false);
        let bytes = point.as_bytes();
        (
            URL_SAFE_NO_PAD.encode(&bytes[1..33]),
            URL_SAFE_NO_PAD.encode(&bytes[33..65]),
        )
    }

    fn der_integer(raw: &[u8]) -> Vec<u8> {
        let start = raw.iter().position(|&byte| byte != 0).unwrap_or(raw.len());
        let trimmed: &[u8] = if start == raw.len() {
            &[0u8][..]
        } else {
            &raw[start..]
        };
        let mut out = vec![0x02];
        if trimmed[0] & 0x80 != 0 {
            out.push((trimmed.len() + 1) as u8);
            out.push(0x00);
        } else {
            out.push(trimmed.len() as u8);
        }
        out.extend_from_slice(trimmed);
        out
    }

    fn der_signature_from_raw(raw: &[u8]) -> Vec<u8> {
        let mut body = der_integer(&raw[..32]);
        body.extend_from_slice(&der_integer(&raw[32..]));
        let mut out = vec![0x30];
        if body.len() < 0x80 {
            out.push(body.len() as u8);
        } else {
            out.push(0x81);
            out.push(body.len() as u8);
        }
        out.extend_from_slice(&body);
        out
    }

    #[test]
    fn proof_headers_to_http_headers_match_contract_names_and_optionals() {
        let base = ClientProofHeaders {
            proof_version: "1".to_string(),
            install_id: "install-1".to_string(),
            key_id: "key-1".to_string(),
            timestamp: "1700000000000".to_string(),
            nonce: "nonce-1234567890abcdef".to_string(),
            token_hash: "a".repeat(64),
            proof: "v1.payload.signature".to_string(),
            public_key: None,
            attestation: None,
        };
        let names = |headers: &ClientProofHeaders| {
            headers
                .to_http_headers()
                .into_iter()
                .map(|(name, _)| name)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names(&base),
            vec![
                "X-Tjg-Proof-Version",
                "X-Tjg-Install-Id",
                "X-Tjg-Key-Id",
                "X-Tjg-Timestamp",
                "X-Tjg-Nonce",
                "X-Tjg-Token-Hash",
                "X-Tjg-Proof",
            ]
        );

        let with_optionals = ClientProofHeaders {
            public_key: Some("  public-key-jwk  ".to_string()),
            attestation: Some("  attestation-token  ".to_string()),
            ..base.clone()
        };
        let http_headers = with_optionals.to_http_headers();
        let token_hash = "a".repeat(64);
        assert_eq!(
            http_headers
                .iter()
                .map(|(name, value)| (*name, value.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("X-Tjg-Proof-Version", "1"),
                ("X-Tjg-Install-Id", "install-1"),
                ("X-Tjg-Key-Id", "key-1"),
                ("X-Tjg-Timestamp", "1700000000000"),
                ("X-Tjg-Nonce", "nonce-1234567890abcdef"),
                ("X-Tjg-Token-Hash", token_hash.as_str()),
                ("X-Tjg-Proof", "v1.payload.signature"),
                ("X-Tjg-Public-Key", "public-key-jwk"),
                ("X-Tjg-Attestation", "attestation-token"),
            ]
        );

        let blank_optionals = ClientProofHeaders {
            public_key: Some("   ".to_string()),
            attestation: Some(String::new()),
            ..base
        };
        assert_eq!(names(&blank_optionals).len(), 7);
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
    fn canonical_jwk_from_point_matches_verifying_key() {
        let signing_key = fixed_signing_key();
        let point = signing_key.verifying_key().to_sec1_point(false);
        assert_eq!(point.as_bytes().len(), P256_UNCOMPRESSED_POINT_BYTES);
        assert_eq!(
            canonical_public_jwk_from_point(point.as_bytes()).expect("valid point"),
            canonical_public_jwk(signing_key.verifying_key())
        );
        assert!(canonical_public_jwk_from_point(&[0x04]).is_err());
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
    fn legacy_v1_software_metadata_still_loads() {
        let signing_key = fixed_signing_key();
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        let legacy = serde_json::json!({
            "version": 1,
            "installId": "legacy-install",
            "keyId": key_id_for_jwk(&jwk),
            "publicKey": jwk,
            "privateKey": URL_SAFE_NO_PAD.encode(signing_key.to_bytes()),
        });
        let stored: StoredIdentity = serde_json::from_value(legacy).expect("legacy json");
        let identity = parse_stored_identity(&stored).expect("legacy identity");
        assert_eq!(identity.view.install_id, "legacy-install");
        assert_eq!(identity.signer.backing_label(), BACKING_SOFTWARE);
    }

    #[test]
    fn hardware_metadata_validation_rejects_tampered_key_id_and_non_canonical_jwk() {
        let signing_key = fixed_signing_key();
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        let valid = StoredIdentity {
            version: IDENTITY_VERSION,
            install_id: "hardware-install".to_string(),
            key_id: key_id_for_jwk(&jwk),
            public_key: jwk.clone(),
            private_key: None,
            backing: Some(BACKING_HARDWARE.to_string()),
        };
        assert!(validate_hardware_metadata(&valid).is_ok());

        let mut tampered = valid.clone();
        tampered.key_id = "wrong-key-id".to_string();
        assert!(validate_hardware_metadata(&tampered).is_err());

        let (x, y) = jwk_coordinates(&signing_key);
        let mut non_canonical = valid.clone();
        non_canonical.public_key = format!(r#"{{"kty":"EC","crv":"P-256","x":"{x}","y":"{y}"}}"#);
        assert!(validate_hardware_metadata(&non_canonical).is_err());
    }

    #[test]
    fn hardware_metadata_is_rejected_on_non_mobile_platforms() {
        let signing_key = fixed_signing_key();
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        let stored = StoredIdentity {
            version: IDENTITY_VERSION,
            install_id: "hardware-install".to_string(),
            key_id: key_id_for_jwk(&jwk),
            public_key: jwk,
            private_key: None,
            backing: Some(BACKING_HARDWARE.to_string()),
        };
        if !cfg!(any(target_os = "android", target_os = "ios")) {
            assert!(parse_stored_identity(&stored).is_err());
        }
    }

    #[test]
    fn signed_proof_verifies_with_public_key() {
        let signing_key = fixed_signing_key();
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        let key_id = key_id_for_jwk(&jwk);
        let install_id = "install-test";
        let token_hash = sha256_hex("access-token");
        let nonce = "nonce-1234567890abcdef";
        let signer = IdentitySigner::Software(signing_key.clone());
        let proof = build_signed_proof(
            &signer,
            install_id,
            &key_id,
            "get",
            "/_matrix/client/v3/sync?timeout=30000",
            &token_hash,
            1_700_000_000_000,
            nonce,
            None,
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
    fn signed_proof_with_attestation_appends_trimmed_digest_as_ninth_line() {
        let signing_key = fixed_signing_key();
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        let key_id = key_id_for_jwk(&jwk);
        let install_id = "install-attested";
        let token_hash = sha256_hex("access-token");
        let nonce = "nonce-attestation-0001";
        let signer = IdentitySigner::Software(signing_key.clone());
        let proof = build_signed_proof(
            &signer,
            install_id,
            &key_id,
            "POST",
            "/_matrix/client/v3/sync",
            &token_hash,
            1_700_000_000_000,
            nonce,
            Some("  platform-attestation-token  "),
        )
        .expect("build proof");

        let signature_b64 = proof.split('.').nth(2).expect("signature");
        let signature_bytes = URL_SAFE_NO_PAD
            .decode(signature_b64)
            .expect("decode signature");
        let signature = Signature::from_slice(&signature_bytes).expect("signature encoding");
        let signing_input = format!(
            "v1\n{install_id}\n{key_id}\n1700000000000\n{nonce}\nPOST\n/_matrix/client/v3/sync\n{token_hash}\n{}",
            sha256_hex("platform-attestation-token")
        );
        signing_key
            .verifying_key()
            .verify(signing_input.as_bytes(), &signature)
            .expect("signature with attestation digest must verify");
    }

    #[test]
    fn signed_proof_treats_blank_attestation_as_absent() {
        let signing_key = fixed_signing_key();
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        let key_id = key_id_for_jwk(&jwk);
        let signer = IdentitySigner::Software(signing_key.clone());
        let proof = build_signed_proof(
            &signer,
            "install-plain",
            &key_id,
            "GET",
            "/_matrix/client/v3/sync",
            "anonymous",
            1_700_000_000_000,
            "nonce-plain-0001",
            Some("   "),
        )
        .expect("build proof");

        let signature_b64 = proof.split('.').nth(2).expect("signature");
        let signature_bytes = URL_SAFE_NO_PAD
            .decode(signature_b64)
            .expect("decode signature");
        let signature = Signature::from_slice(&signature_bytes).expect("signature encoding");
        let signing_input = format!(
            "v1\ninstall-plain\n{key_id}\n1700000000000\nnonce-plain-0001\nGET\n/_matrix/client/v3/sync\nanonymous"
        );
        signing_key
            .verifying_key()
            .verify(signing_input.as_bytes(), &signature)
            .expect("blank attestation must keep 8-line signing input");
    }

    #[test]
    fn der_signature_roundtrips_to_fixed_raw_encoding() {
        let signing_key = fixed_signing_key();
        let signature: Signature = signing_key.sign(b"tjg-device-identity-der");
        let raw = signature.to_bytes();
        assert_eq!(raw.len(), SIGNATURE_BYTES);
        let der = der_signature_from_raw(&raw);
        assert_eq!(
            der_to_fixed_ecdsa_signature(&der).expect("convert DER"),
            raw.to_vec()
        );
    }

    #[test]
    fn der_signature_handles_high_bit_leading_zero() {
        let mut raw = [0u8; SIGNATURE_BYTES];
        raw[0] = 0x80;
        raw[1..32].copy_from_slice(&[0x11; 31]);
        raw[32] = 0x7f;
        raw[33..].copy_from_slice(&[0x22; 31]);
        let der = der_signature_from_raw(&raw);
        // r 首字节最高位为 1，DER 必须补 0x00：0x02 0x21 0x00 0x80 ...
        assert_eq!(&der[2..5], &[0x02, 0x21, 0x00]);
        assert_eq!(
            der_to_fixed_ecdsa_signature(&der).expect("convert DER"),
            raw.to_vec()
        );
    }

    #[test]
    fn der_signature_rejects_malformed_encodings() {
        assert!(der_to_fixed_ecdsa_signature(&[]).is_err());
        assert!(
            der_to_fixed_ecdsa_signature(&[0x31, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01])
                .is_err()
        );
        // 尾部多余字节
        let mut trailing = der_signature_from_raw(&[1u8; SIGNATURE_BYTES]);
        trailing.push(0x00);
        assert!(der_to_fixed_ecdsa_signature(&trailing).is_err());
        // 非最小整数编码：0x00 0x7f 应为 0x7f
        assert!(
            der_to_fixed_ecdsa_signature(&[
                0x30, 0x08, 0x02, 0x02, 0x00, 0x7f, 0x02, 0x02, 0x00, 0x7f
            ])
            .is_err()
        );
        // 负整数
        assert!(
            der_to_fixed_ecdsa_signature(&[0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x01])
                .is_err()
        );
        // 标量超过 32 字节
        let mut oversized = vec![0x30, 0x48, 0x02, 0x21, 0x01];
        oversized.extend_from_slice(&[0x11; 32]);
        oversized.extend_from_slice(&[0x02, 0x21, 0x01]);
        oversized.extend_from_slice(&[0x22; 32]);
        assert!(der_to_fixed_ecdsa_signature(&oversized).is_err());
    }

    #[test]
    fn canonicalize_public_jwk_rejects_non_canonical_or_off_curve() {
        let signing_key = fixed_signing_key();
        let jwk = canonical_public_jwk(signing_key.verifying_key());
        assert_eq!(canonicalize_public_jwk(&jwk).expect("valid"), jwk);

        let (x, y) = jwk_coordinates(&signing_key);
        let reordered = format!(r#"{{"kty":"EC","crv":"P-256","x":"{x}","y":"{y}"}}"#);
        assert!(canonicalize_public_jwk(&reordered).is_err());

        let off_curve = r#"{"crv":"P-256","kty":"EC","x":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","y":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}"#;
        assert!(canonicalize_public_jwk(off_curve).is_err());
    }

    #[test]
    fn sha256_hex_matches_standard_vector() {
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(ANONYMOUS_TOKEN_HASH, "anonymous");
    }

    #[test]
    fn shared_protocol_fixture_vectors_verify_with_device_identity() {
        let raw = include_str!(
            "../../../src/services/matrix/network/__tests__/fixtures/tjg-client-proof-v1-vectors.json"
        );
        let fixture: serde_json::Value = serde_json::from_str(raw).expect("fixture json");
        let jwk = fixture["test_key"]["canonical_public_jwk"]
            .as_str()
            .expect("canonical jwk");
        let expected_key_id = fixture["test_key"]["key_id"].as_str().expect("key_id");
        assert_eq!(key_id_for_jwk(jwk), expected_key_id);
        let verifying_key = parse_public_jwk(jwk).expect("fixture public key");
        let vectors = fixture["vectors"].as_array().expect("vectors");
        assert!(vectors.len() >= 9);
        for vector in vectors {
            let name = vector["name"].as_str().expect("name");
            let payload = &vector["payload"];
            let signing_input = format!(
                "v1\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
                payload["install_id"].as_str().expect("install_id"),
                payload["key_id"].as_str().expect("key_id"),
                payload["ts"].as_i64().expect("ts"),
                payload["nonce"].as_str().expect("nonce"),
                payload["method"].as_str().expect("method"),
                payload["path"].as_str().expect("path"),
                payload["token_hash"].as_str().expect("token_hash"),
            );
            assert_eq!(
                signing_input,
                vector["signing_input"].as_str().expect("signing_input"),
                "{name}"
            );
            assert_eq!(payload["key_id"].as_str(), Some(expected_key_id), "{name}");
            let proof = vector["headers"]["X-Tjg-Proof"].as_str().expect("proof");
            let mut parts = proof.split('.');
            assert_eq!(parts.next(), Some("v1"), "{name}");
            let payload_b64 = parts.next().expect("payload");
            let signature_b64 = parts.next().expect("signature");
            assert!(parts.next().is_none(), "{name}");
            let decoded_payload: serde_json::Value = serde_json::from_slice(
                &URL_SAFE_NO_PAD.decode(payload_b64).expect("decode payload"),
            )
            .expect("payload json");
            assert_eq!(&decoded_payload, payload, "{name}");
            let signature_bytes = URL_SAFE_NO_PAD
                .decode(signature_b64)
                .expect("decode signature");
            assert_eq!(signature_bytes.len(), SIGNATURE_BYTES, "{name}");
            let signature = Signature::from_slice(&signature_bytes).expect("signature encoding");
            let verify_result = verifying_key.verify(signing_input.as_bytes(), &signature);
            let expected_valid = vector["expected"]["valid"]
                .as_bool()
                .expect("expected.valid");
            if expected_valid {
                verify_result.unwrap_or_else(|_| panic!("{name}: valid vector must verify"));
            } else {
                // 无效向量覆盖的是服务端上下文校验（时间窗 / 路径 / key_id / token_hash），
                // 因此这里只断言向量确实带有明确期望错误码；个别向量签名本身也会失败。
                assert!(
                    vector["expected"]["matrix_code"].as_str().is_some(),
                    "{name}: invalid vector must declare matrix_code"
                );
            }
        }
    }
}
