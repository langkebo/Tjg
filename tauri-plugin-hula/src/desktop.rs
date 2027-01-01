use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<Hula<R>> {
  Ok(Hula(app.clone()))
}

/// Access to the hula APIs.
pub struct Hula<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Hula<R> {
  pub fn ping(&self, payload: PingRequest) -> crate::Result<PingResponse> {
    Ok(PingResponse {
      value: payload.value,
    })
  }

  /// 桌面端不支持系统通知点击事件的原生捕获（K-46），返回空载荷。
  pub fn take_notification_tap(&self) -> crate::Result<NotificationTapResponse> {
    Ok(NotificationTapResponse::default())
  }

  /// 桌面端通话音频路由由浏览器/系统管理，无需原生切换。
  pub fn set_call_audio_route(&self, _active: bool, _speaker_on: bool) -> crate::Result<()> {
    Ok(())
  }
}
