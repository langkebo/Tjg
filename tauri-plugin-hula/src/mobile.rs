use serde::de::DeserializeOwned;
use tauri::{
    AppHandle, Runtime,
    plugin::{PluginApi, PluginHandle},
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_hula);

// initializes the Kotlin or Swift plugin classes
pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> crate::Result<Hula<R>> {
    #[cfg(target_os = "android")]
    let handle = api.register_android_plugin("com.plugin.hula", "ExamplePlugin")?;
    #[cfg(target_os = "ios")]
    let handle = api.register_ios_plugin(init_plugin_hula)?;
    Ok(Hula(handle))
}

/// Access to the hula APIs.
pub struct Hula<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> Hula<R> {
    pub fn ping(&self, payload: PingRequest) -> crate::Result<PingResponse> {
        self.0
            .run_mobile_plugin("ping", payload)
            .map_err(Into::into)
    }

    /// 获取或生成硬件绑定的设备身份密钥（Android Keystore / iOS Secure Enclave），
    /// 返回 base64 编码的未压缩 P-256 公钥点（65 字节，0x04 前缀）。
    pub fn device_identity_ensure_key(&self) -> crate::Result<String> {
        let response: DeviceIdentityKeyResponse =
            self.0.run_mobile_plugin("deviceIdentityEnsureKey", ())?;
        response.public_key.ok_or_else(|| {
            crate::Error::DeviceIdentity("missing publicKey in ensure key response".into())
        })
    }

    /// 删除硬件绑定的设备身份密钥（服务端吊销后重置安装身份）。
    pub fn device_identity_delete_key(&self) -> crate::Result<()> {
        let _: EmptyResponse = self
            .0
            .run_mobile_plugin("deviceIdentityDeleteKey", ())?;
        Ok(())
    }

    /// 用硬件绑定密钥对 base64 编码的消息签名，返回 base64 编码的 DER ECDSA 签名。
    pub fn device_identity_sign(&self, message: &str) -> crate::Result<String> {
        let response: DeviceIdentitySignResponse = self.0.run_mobile_plugin(
            "deviceIdentitySign",
            DeviceIdentitySignRequest {
                message: message.to_string(),
            },
        )?;
        response.signature.ok_or_else(|| {
            crate::Error::DeviceIdentity("missing signature in sign response".into())
        })
    }

    /// 采集平台应用证明凭证（Android Play Integrity / iOS DeviceCheck）。
    ///
    /// 返回平台签发的凭证原文，由上层放入 `X-Tjg-Attestation` 并纳入 Proof 第 9 行签名摘要。
    pub fn client_attestation(&self, nonce: &str) -> crate::Result<String> {
        let response: ClientAttestationResponse = self.0.run_mobile_plugin(
            "clientAttestation",
            ClientAttestationRequest {
                nonce: nonce.to_string(),
            },
        )?;
        response.attestation.ok_or_else(|| {
            crate::Error::ClientAttestation("missing attestation in response".into())
        })
    }

    /// 取走原生侧待处理的系统通知点击事件（K-46）。
    ///
    /// 仅 Android 插件实现了 Intent 捕获；iOS 暂未接入，返回空载荷由前端忽略。
    #[cfg(target_os = "android")]
    pub fn take_notification_tap(&self) -> crate::Result<NotificationTapResponse> {
        self.0
            .run_mobile_plugin("takeNotificationTap", ())
            .map_err(Into::into)
    }

    #[cfg(not(target_os = "android"))]
    pub fn take_notification_tap(&self) -> crate::Result<NotificationTapResponse> {
        Ok(NotificationTapResponse::default())
    }

    /// 取原生窗口安全区与 IME 高度（D-44）；iOS 继续使用 CSS env()，这里返回 0。
    #[cfg(not(target_os = "android"))]
    pub fn get_viewport_insets(&self) -> crate::Result<ViewportInsetsResponse> {
        Ok(ViewportInsetsResponse::default())
    }

    /// 切换通话音频路由：Android 用 `AudioManager`（MODE_IN_COMMUNICATION +
    /// isSpeakerphoneOn），iOS 用 `AVAudioSession`（voiceChat + overrideOutputAudioPort）。
    #[cfg(any(target_os = "android", target_os = "ios"))]
    pub fn set_call_audio_route(&self, active: bool, speaker_on: bool) -> crate::Result<()> {
        let _: EmptyResponse = self.0.run_mobile_plugin(
            "setCallAudioRoute",
            CallAudioRouteRequest {
                active,
                speaker_on,
            },
        )?;
        Ok(())
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub fn set_call_audio_route(&self, _active: bool, _speaker_on: bool) -> crate::Result<()> {
        Ok(())
    }
}

/// Android Keystore 后端（D2）：keyring 没有 Android 实现，SecureStore 通过这里落到
/// 系统密钥库保护的 AES/GCM 加解密。
#[cfg(target_os = "android")]
impl<R: Runtime> Hula<R> {
    /// 加密明文，返回 base64(iv || ciphertext)。
    pub fn keystore_encrypt(&self, plaintext: &str) -> crate::Result<String> {
        let response: KeystorePayloadResponse = self.0.run_mobile_plugin(
            "keystoreEncrypt",
            KeystoreEncryptRequest {
                plaintext: plaintext.to_string(),
            },
        )?;
        response
            .payload
            .ok_or_else(|| crate::Error::Keystore("missing payload in encrypt response".into()))
    }

    /// 解密 base64(iv || ciphertext)，返回明文。
    pub fn keystore_decrypt(&self, payload: &str) -> crate::Result<String> {
        let response: KeystorePayloadResponse = self.0.run_mobile_plugin(
            "keystoreDecrypt",
            KeystoreDecryptRequest {
                payload: payload.to_string(),
            },
        )?;
        response
            .payload
            .ok_or_else(|| crate::Error::Keystore("missing payload in decrypt response".into()))
    }

    /// 启动 Android 前台定位服务。
    pub fn start_geolocation_updates(&self) -> crate::Result<()> {
        let _: EmptyResponse = self.0.run_mobile_plugin("startGeolocationUpdates", ())?;
        Ok(())
    }

    /// 停止 Android 前台定位服务并清空快照。
    pub fn stop_geolocation_updates(&self) -> crate::Result<()> {
        let _: EmptyResponse = self.0.run_mobile_plugin("stopGeolocationUpdates", ())?;
        Ok(())
    }

    /// 启动 Android 消息同步保活前台服务，返回原生的启动结果（D-01）。
    pub fn start_message_keep_alive(&self) -> crate::Result<MessageKeepAliveStartResponse> {
        self.0
            .run_mobile_plugin("startMessageKeepAlive", ())
            .map_err(Into::into)
    }

    /// 停止 Android 消息同步保活前台服务。
    pub fn stop_message_keep_alive(&self) -> crate::Result<()> {
        let _: EmptyResponse = self.0.run_mobile_plugin("stopMessageKeepAlive", ())?;
        Ok(())
    }

    /// 读取前台定位服务缓存的最新位置或错误。
    pub fn take_geolocation_snapshot(&self) -> crate::Result<MobileGeolocationSnapshot> {
        self.0
            .run_mobile_plugin("takeGeolocationSnapshot", ())
            .map_err(Into::into)
    }

    /// 读取原生窗口安全区与 IME 高度（D-44）。
    pub fn get_viewport_insets(&self) -> crate::Result<ViewportInsetsResponse> {
        self.0
            .run_mobile_plugin("getViewportInsets", ())
            .map_err(Into::into)
    }
}
