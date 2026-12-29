use serde::{Deserialize, Serialize};
use std::sync::RwLock;
use tauri::State;
use tracing::info;

use crate::{AppData, configuration::Settings};

/// 前端实际使用的 Matrix homeserver 地址（由登录/引导流程上报）。
/// 健康检查必须探测该地址，不能使用后端网关地址 backend.base_url。
static REPORTED_HOMESERVER_URL: RwLock<Option<String>> = RwLock::new(None);

#[tauri::command]
pub fn report_matrix_homeserver(url: String) {
    let trimmed = url.trim().trim_end_matches('/').to_string();
    if trimmed.is_empty() {
        return;
    }
    if let Ok(mut guard) = REPORTED_HOMESERVER_URL.write() {
        *guard = Some(trimmed);
    }
}

pub fn get_reported_matrix_homeserver() -> Option<String> {
    REPORTED_HOMESERVER_URL
        .read()
        .ok()
        .and_then(|guard| guard.clone())
}

#[tauri::command]
pub async fn get_settings(state: State<'_, AppData>) -> Result<Settings, String> {
    Ok(state.config.read().await.clone())
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettingsParams {
    base_url: String,
    ws_url: String,
}

#[tauri::command]
pub async fn update_settings(
    state: State<'_, AppData>,
    settings: UpdateSettingsParams,
) -> Result<(), String> {
    let base_url = settings.base_url.clone();
    {
        let mut config = state.config.write().await;
        config.backend.base_url = settings.base_url.clone();
        config.backend.ws_url = settings.ws_url;
        info!("update settings: {:?}", config);
    }
    // 后端地址变更后按新主机名单重新装载客户端 mTLS 证书。
    crate::utils::client_mtls::configure(&base_url).await;
    Ok(())
}
