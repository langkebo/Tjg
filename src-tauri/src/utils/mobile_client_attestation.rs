//! 移动端应用证明凭证采集后端（Android Play Integrity / iOS DeviceCheck）。
//!
//! 通过本地插件 `tauri-plugin-hula` 的 `clientAttestation` 命令在原生侧获取凭证：
//! - Android：Play Integrity 经典 API 完整性令牌（nonce 为本次挑战）；
//! - iOS：DeviceCheck 设备令牌（base64）。
//!
//! 凭证不是秘密，但属于平台签发的完整性证明，原样交给 Rust 侧计算摘要并随 Proof 发送。
//! 调用约定同 `mobile_identity_key`：切到独立线程等待回调，避免阻塞主线程死锁。

use std::sync::OnceLock;
use std::sync::mpsc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use tauri::AppHandle;
use tauri_plugin_hula::HulaExt;
use tracing::warn;

/// 平台证明可能涉及网络往返（Play Integrity / DeviceCheck），超时留足余量。
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const NONCE_BYTES: usize = 16;

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// 注入 AppHandle（由 `common_setup` 在启动时调用）。
pub fn init(app: AppHandle) {
    let _ = APP_HANDLE.set(app);
}

/// 采集平台应用证明凭证；未初始化、平台不支持或调用失败时返回错误，由上层降级。
pub fn collect() -> Result<String, String> {
    let Some(app) = APP_HANDLE.get().cloned() else {
        warn!("[CLIENT_ATTESTATION] mobile attestation backend is not initialized");
        return Err("mobile attestation backend is not initialized".to_string());
    };
    let mut nonce_bytes = [0u8; NONCE_BYTES];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let nonce = URL_SAFE_NO_PAD.encode(nonce_bytes);

    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(app.hula().client_attestation(&nonce));
    });

    match rx.recv_timeout(CALL_TIMEOUT) {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err("client attestation timed out".to_string()),
    }
}
