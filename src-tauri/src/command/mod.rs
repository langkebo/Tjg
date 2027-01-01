use tauri::{AppHandle, Manager};
#[cfg(mobile)]
use tauri_plugin_hula::{HulaExt, NotificationTapResponse};

use crate::AppData;

pub mod admin_command;
pub mod ai_command;
pub mod app_state_command;
pub mod asset_command;
pub mod chat_history_command;
pub mod client_mtls_command;
pub mod config_command;
pub mod contact_command;
pub mod database_command;
pub mod device_identity_command;
pub mod external_url_command;
pub mod file_manager_command;
pub mod geolocation_command;
pub mod markdown_command;
pub mod message_command;
pub mod message_mark_command;
pub mod microphone_command;
pub mod room_member_command;
pub mod secure_storage;
pub mod setting_command;
pub mod upload_command;
pub mod user_command;

// A custom task for setting the state of a setup task
#[tauri::command]
#[allow(
    clippy::result_unit_err,
    reason = "startup task failure only signals the frontend to retry; keep () to preserve the existing IPC contract"
)]
pub async fn set_complete(app: AppHandle, task: String) -> Result<(), ()> {
    tracing::info!("set_complete: {}", task);
    let Some(state) = app.try_state::<AppData>() else {
        tracing::warn!("set_complete called before AppData is ready: {}", task);
        return Ok(());
    };

    match task.as_str() {
        "frontend" => *state.frontend_task.lock().await = true,
        "backend" => *state.backend_task.lock().await = true,
        _ => {
            tracing::warn!("set_complete received unknown task: {}", task);
        }
    }
    // 不再自动隐藏启动画面，由前端页面渲染完成后主动调用 hide_splash_screen
    tracing::info!("set_complete {}: {:?}", task, state.frontend_task);
    tracing::info!("set_complete {}: {:?}", task, state.backend_task);
    Ok(())
}

/// 取走原生侧捕获的系统通知点击事件（K-46）。
///
/// Android 通知插件的 `actionPerformed` 载荷缺少 `extra`（`notification` 为 null），
/// 改由本地 hula 插件从 Activity Intent 读取 `NotificationId` / `NotificationUserAction`，
/// 前端通过该命令取回后按通知 ID 反查会话。无待处理点击时返回 None。
/// 启动 Android 消息同步保活前台服务的结果（D-01）。
///
/// `started=false` 表示原生判定当前不在前台而未发起 `startForegroundService`，
/// 前端保留未启动状态并在 `system-resumed` 时重试。
#[cfg(target_os = "android")]
#[derive(Debug, Clone, serde::Serialize)]
pub struct MessageKeepAliveStartStatus {
    pub started: bool,
    pub reason: Option<String>,
}

/// 启动 Android 消息同步保活前台服务（登录进入主界面后调用）。
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn start_message_keep_alive(
    app: AppHandle,
) -> Result<MessageKeepAliveStartStatus, String> {
    let result =
        tauri::async_runtime::spawn_blocking(move || app.hula().start_message_keep_alive())
            .await
            .map_err(|err| format!("start_message_keep_alive join error: {err}"))?;

    match result {
        Ok(response) => Ok(MessageKeepAliveStartStatus {
            started: response.started,
            reason: response.reason,
        }),
        Err(err) => {
            tracing::warn!("start_message_keep_alive failed: {err}");
            Err(err.to_string())
        }
    }
}

/// 停止 Android 消息同步保活前台服务（退出登录时调用）。
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn stop_message_keep_alive(app: AppHandle) -> Result<(), String> {
    let result = tauri::async_runtime::spawn_blocking(move || app.hula().stop_message_keep_alive())
        .await
        .map_err(|err| format!("stop_message_keep_alive join error: {err}"))?;

    match result {
        Ok(()) => Ok(()),
        Err(err) => {
            tracing::warn!("stop_message_keep_alive failed: {err}");
            Err(err.to_string())
        }
    }
}

/// 读取原生窗口安全区与 IME 高度（D-44）。
///
/// Android 10 / WebView 91 上 `env(safe-area-inset-*)` 与 `visualViewport` 均不可靠，
/// 前端通过该命令取原生 `WindowInsets` 兜底；iOS 返回全 0（继续走 CSS env()）。
#[cfg(mobile)]
#[tauri::command]
pub async fn get_viewport_insets(
    app: AppHandle,
) -> Result<tauri_plugin_hula::ViewportInsetsResponse, String> {
    let result = tauri::async_runtime::spawn_blocking(move || app.hula().get_viewport_insets())
        .await
        .map_err(|err| format!("get_viewport_insets join error: {err}"))?;

    result.map_err(|err| {
        tracing::warn!("get_viewport_insets failed: {err}");
        err.to_string()
    })
}

/// 切换移动端通话音频路由（Android：MODE_IN_COMMUNICATION + 听筒/扬声器）。
///
/// 语音/视频通话页进入通话态后以 `active=true` 调用，并按扬声器开关实时切换；
/// 挂断/离开通话页时以 `active=false` 恢复系统默认音频模式。iOS 暂为空实现。
#[cfg(mobile)]
#[tauri::command]
pub async fn set_call_audio_route(
    app: AppHandle,
    active: bool,
    speaker_on: bool,
) -> Result<(), String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        app.hula().set_call_audio_route(active, speaker_on)
    })
    .await
    .map_err(|err| format!("set_call_audio_route join error: {err}"))?;

    result.map_err(|err| {
        tracing::warn!("set_call_audio_route failed: {err}");
        err.to_string()
    })
}

#[cfg(mobile)]
#[tauri::command]
pub async fn take_notification_tap(
    app: AppHandle,
) -> Result<Option<NotificationTapResponse>, String> {
    // 插件命令依赖 Android 主线程回调，切到阻塞线程池等待；不占用 async worker。
    let tapped = tauri::async_runtime::spawn_blocking(move || app.hula().take_notification_tap())
        .await
        .map_err(|err| format!("take_notification_tap join error: {err}"))?;

    match tapped {
        Ok(tap) if tap.notification_id.is_some() => Ok(Some(tap)),
        Ok(_) => Ok(None),
        Err(err) => {
            tracing::warn!("take_notification_tap failed: {err}");
            Err(err.to_string())
        }
    }
}
