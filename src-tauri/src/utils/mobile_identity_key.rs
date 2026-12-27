//! 移动端硬件绑定设备身份密钥后端（Android Keystore / iOS Secure Enclave）。
//!
//! 通过本地插件 `tauri-plugin-hula` 在原生侧生成并使用不可导出的 P-256 私钥：
//! - Android：AndroidKeyStore EC 密钥（`PURPOSE_SIGN` / `SHA256withECDSA`）；
//! - iOS：Secure Enclave 密钥（`kSecAttrTokenIDSecureEnclave` + ECDSA-SHA256）。
//!
//! 私钥不会导出到 Rust/JS，只有 65 字节未压缩公钥点与 DER 编码签名跨边界返回。
//! 调用约定同 `android_keystore`：统一切到独立线程等待回调，避免阻塞主线程死锁。

use std::sync::OnceLock;
use std::sync::mpsc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use tauri::AppHandle;
use tauri_plugin_hula::HulaExt;
use tracing::warn;

/// 插件调用超时：硬件密钥生成（尤其首次生成）可能比普通加解密慢，留出足够余量。
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
const UNCOMPRESSED_P256_POINT_BYTES: usize = 65;
const UNCOMPRESSED_POINT_TAG: u8 = 0x04;

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// 注入 AppHandle（由 `common_setup` 在启动时调用）。
pub fn init(app: AppHandle) {
    let _ = APP_HANDLE.set(app);
}

fn run_on_worker<T, F>(operation: &str, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(AppHandle) -> Result<T, tauri_plugin_hula::Error> + Send + 'static,
{
    let Some(app) = APP_HANDLE.get().cloned() else {
        warn!(
            "[DEVICE_IDENTITY] mobile identity key backend unavailable (app handle not initialized), {} skipped",
            operation
        );
        return Err("mobile identity key backend is not initialized".to_string());
    };

    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f(app));
    });

    match rx.recv_timeout(CALL_TIMEOUT) {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(e)) => {
            warn!(
                "[DEVICE_IDENTITY] mobile identity key {} failed: {}",
                operation, e
            );
            Err(e.to_string())
        }
        Err(e) => {
            warn!(
                "[DEVICE_IDENTITY] mobile identity key {} timed out: {:?}",
                operation, e
            );
            Err(format!("mobile identity key {operation} timed out"))
        }
    }
}

/// 获取或生成硬件绑定的设备身份密钥，返回 65 字节未压缩 P-256 公钥点。
pub fn ensure_key() -> Result<Vec<u8>, String> {
    let encoded = run_on_worker("ensure_key", |app| app.hula().device_identity_ensure_key())?;
    let point = STANDARD
        .decode(encoded.trim())
        .map_err(|_| "platform public key is not base64".to_string())?;
    if point.len() != UNCOMPRESSED_P256_POINT_BYTES || point[0] != UNCOMPRESSED_POINT_TAG {
        return Err("platform public key is not an uncompressed P-256 point".to_string());
    }
    Ok(point)
}

/// 删除硬件绑定的设备身份密钥（用于服务端吊销后的身份重置）。
pub fn delete_key() -> Result<(), String> {
    run_on_worker("delete_key", |app| app.hula().device_identity_delete_key())
}

/// 用硬件绑定私钥对消息签名（ECDSA-SHA256），返回 DER 编码签名。
pub fn sign(message: &[u8]) -> Result<Vec<u8>, String> {
    let encoded_message = STANDARD.encode(message);
    let encoded_signature = run_on_worker("sign", move |app| {
        app.hula().device_identity_sign(&encoded_message)
    })?;
    STANDARD
        .decode(encoded_signature.trim())
        .map_err(|_| "platform signature is not base64".to_string())
}
