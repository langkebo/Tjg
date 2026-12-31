/// 查询并（在尚未决定时）请求桌面端麦克风权限。
///
/// macOS 上 CoreAudio 在 TCC 拒绝后仍会打开输入流并返回静音，导致 Rust 录音插件
/// 无法从 startRecording 的返回值得知权限被拒绝；这里用 AVFoundation 的授权状态
/// 做显式前置校验，保证前端能走权限拒绝提示而不是“录音成功但无声”。
#[tauri::command]
pub async fn ensure_microphone_permission() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        ensure_macos_microphone_permission().await
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(true)
    }
}

#[cfg(target_os = "macos")]
async fn ensure_macos_microphone_permission() -> Result<bool, String> {
    use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};

    let Some(media_type) = (unsafe { AVMediaTypeAudio }) else {
        return Err("microphone_unavailable".to_string());
    };
    let status = unsafe { AVCaptureDevice::authorizationStatusForMediaType(media_type) };
    if status == AVAuthorizationStatus::Authorized {
        return Ok(true);
    }
    if status != AVAuthorizationStatus::NotDetermined {
        return Err("permission_denied".to_string());
    }

    let (sender, receiver) = tokio::sync::oneshot::channel::<bool>();
    request_macos_audio_access(media_type, sender);

    match tokio::time::timeout(std::time::Duration::from_secs(60), receiver).await {
        Ok(Ok(true)) => Ok(true),
        Ok(Ok(false)) => Err("permission_denied".to_string()),
        Ok(Err(_)) => Err("permission_denied".to_string()),
        Err(_) => Err("permission_timeout".to_string()),
    }
}

/// 查询并（在尚未决定时）请求桌面端摄像头权限。
///
/// 视频通话在 `placeCall` / `answer` 中会调用 WebView 的 `getUserMedia({ video: true })`，
/// macOS 上提前通过 AVFoundation 申请可避免 WKWebView 直接抛 NotAllowedError。
#[tauri::command]
pub async fn ensure_camera_permission() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        ensure_macos_camera_permission().await
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(true)
    }
}

#[cfg(target_os = "macos")]
async fn ensure_macos_camera_permission() -> Result<bool, String> {
    use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeVideo};

    let Some(media_type) = (unsafe { AVMediaTypeVideo }) else {
        return Err("camera_unavailable".to_string());
    };
    let status = unsafe { AVCaptureDevice::authorizationStatusForMediaType(media_type) };
    if status == AVAuthorizationStatus::Authorized {
        return Ok(true);
    }
    if status != AVAuthorizationStatus::NotDetermined {
        return Err("permission_denied".to_string());
    }

    let (sender, receiver) = tokio::sync::oneshot::channel::<bool>();
    request_macos_media_access(media_type, sender);

    match tokio::time::timeout(std::time::Duration::from_secs(60), receiver).await {
        Ok(Ok(true)) => Ok(true),
        Ok(Ok(false)) => Err("permission_denied".to_string()),
        Ok(Err(_)) => Err("permission_denied".to_string()),
        Err(_) => Err("permission_timeout".to_string()),
    }
}

#[cfg(target_os = "macos")]
fn request_macos_audio_access(
    media_type: &objc2_av_foundation::AVMediaType,
    sender: tokio::sync::oneshot::Sender<bool>,
) {
    request_macos_media_access(media_type, sender);
}

#[cfg(target_os = "macos")]
fn request_macos_media_access(
    media_type: &objc2_av_foundation::AVMediaType,
    sender: tokio::sync::oneshot::Sender<bool>,
) {
    use block2::RcBlock;
    use objc2_av_foundation::AVCaptureDevice;

    let sender = std::sync::Mutex::new(Some(sender));
    let handler = RcBlock::new(move |granted: objc2::runtime::Bool| {
        if let Some(sender) = sender.lock().ok().and_then(|mut guard| guard.take()) {
            let _ = sender.send(granted.as_bool());
        }
    });
    unsafe {
        AVCaptureDevice::requestAccessForMediaType_completionHandler(media_type, &handler);
    }
}
