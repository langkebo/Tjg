/// 将固定分发的客户端 mTLS 证书/私钥导入系统安全存储（桌面/iOS Keychain、Android Keystore）。
///
/// 仅原生层读取 PEM 文件；JS 只能传路径与 credential_id 并拿回公开的证书
/// SHA-256 指纹，私钥内容不经过 IPC，也不会暴露给 WebView。
#[tauri::command]
pub async fn import_client_mtls_identity(
    cert_path: String,
    key_path: String,
    credential_id: Option<String>,
    remove_sources: Option<bool>,
) -> Result<String, String> {
    crate::utils::client_mtls::import_identity_from_files(
        &cert_path,
        &key_path,
        credential_id.as_deref(),
        remove_sources.unwrap_or(true),
    )
    .await
}
