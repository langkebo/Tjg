//! 客户端设备身份与 TJG-Client-Proof v1 签名命令。
//!
//! 前端只拿到公开身份与已签名的请求头；私钥始终留在 Rust 侧安全存储中。

use crate::utils::device_identity::{self, ClientDeviceIdentityView, ClientProofHeaders};

/// 返回当前安装实例的公开设备身份（`installId` / `keyId` / 公钥 JWK）。
#[tauri::command]
pub async fn get_client_device_identity() -> Result<ClientDeviceIdentityView, String> {
    tauri::async_runtime::spawn_blocking(device_identity::public_identity)
        .await
        .map_err(|err| format!("get_client_device_identity join error: {err}"))?
}

/// 为单次 HTTP 请求生成 TJG-Client-Proof v1 头集合。
#[tauri::command]
pub async fn sign_client_proof(
    method: String,
    path: String,
    token: Option<String>,
    include_public_key: bool,
    timestamp_ms: Option<i64>,
) -> Result<ClientProofHeaders, String> {
    tauri::async_runtime::spawn_blocking(move || {
        device_identity::sign_proof_with_timestamp(
            &method,
            &path,
            token.as_deref(),
            include_public_key,
            timestamp_ms,
        )
    })
    .await
    .map_err(|err| format!("sign_client_proof join error: {err}"))?
}

/// 服务端返回 `M_CLIENT_REVOKED` 且本地会话已清理后，重置设备身份并返回新公开身份。
#[tauri::command]
pub async fn reset_client_device_identity() -> Result<ClientDeviceIdentityView, String> {
    tauri::async_runtime::spawn_blocking(device_identity::reset_device_identity)
        .await
        .map_err(|err| format!("reset_client_device_identity join error: {err}"))?
}
