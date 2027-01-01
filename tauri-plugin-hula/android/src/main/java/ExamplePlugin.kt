package com.plugin.hula

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Rect
import android.media.AudioManager
import android.os.Process
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import app.tauri.plugin.Invoke
import com.google.android.play.core.integrity.IntegrityManagerFactory
import com.google.android.play.core.integrity.IntegrityTokenRequest
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class PingArgs {
  var value: String? = null
}

/**
 * Android Keystore 加解密参数（D2）。
 *
 * keyring 3.x 没有 Android 后端，secure storage 只能退化为 master-key 加密文件；
 * 这里提供系统密钥库（AndroidKeyStore）保护的 AES/GCM 加解密，作为原生后端。
 */
@InvokeArg
class KeystoreEncryptArgs {
  var plaintext: String? = null
}

@InvokeArg
class KeystoreDecryptArgs {
  var payload: String? = null
}

/** 设备身份硬件密钥签名参数（message 为 base64 编码的待签名字节）。 */
@InvokeArg
class DeviceIdentitySignArgs {
  var message: String? = null
}

/** 应用证明采集参数（nonce 为 base64url 编码的一次性挑战）。 */
@InvokeArg
class ClientAttestationArgs {
  var nonce: String? = null
}

/** 通话音频路由参数：active=false 退出通话音频模式；active=true 按 speakerOn 切换听筒/扬声器。 */
@InvokeArg
class CallAudioRouteArgs {
  var active: Boolean = false
  var speakerOn: Boolean = false
}

@TauriPlugin
class ExamplePlugin(private val activity: Activity): Plugin(activity) {
    private val implementation = Example()

    companion object {
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "hula-secure-store-v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
        private const val GCM_IV_BYTES = 12
        private const val DEVICE_IDENTITY_KEY_ALIAS = "tjg-client-device-identity-v1"
        private const val P256_COORDINATE_BYTES = 32
        private const val P256_UNCOMPRESSED_POINT_BYTES = 65

        // 与 tauri-plugin-notification Android 端 TauriNotificationManager 中的 Intent extra 键保持一致
        private const val NOTIFICATION_ID_EXTRA = "NotificationId"
        private const val NOTIFICATION_ACTION_EXTRA = "NotificationUserAction"
    }

    /** 已捕获过点击的 Intent 引用，避免 webview 重建等场景重复上报同一次点击 */
    private var lastCapturedIntent: Intent? = null
    private var pendingNotificationId: Int? = null
    private var pendingNotificationActionId: String? = null

    /** 前台定位服务广播的最新位置快照（JSON 字符串）与错误码 */
    private var latestLocationJson: String? = null
    private var latestLocationError: String? = null
    private var locationReceiverRegistered = false

    /**
     * 接收前台定位服务的广播。
     *
     * 原生服务只负责采集位置并写入进程内快照，前端通过 [takeGeolocationSnapshot]
     * 轮询读取后再走 Matrix SDK 服务层上报。
     */
    private val locationReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                LocationForegroundService.ACTION_LOCATION_UPDATE -> {
                    val payload = intent.getStringExtra(LocationForegroundService.EXTRA_PAYLOAD)
                    if (payload != null) {
                        synchronized(this@ExamplePlugin) {
                            latestLocationJson = payload
                            latestLocationError = null
                        }
                    }
                }
                LocationForegroundService.ACTION_LOCATION_ERROR -> {
                    val error = intent.getStringExtra(LocationForegroundService.EXTRA_ERROR)
                    synchronized(this@ExamplePlugin) {
                        latestLocationError = error ?: "position_unavailable"
                    }
                }
            }
        }
    }

    override fun load(webView: WebView) {
        super.load(webView)
        captureNotificationTap(activity.intent)
        registerLocationReceiver()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        captureNotificationTap(intent)
    }

    override fun onDestroy() {
        unregisterLocationReceiver()
        super.onDestroy()
    }

    private fun registerLocationReceiver() {
        if (locationReceiverRegistered) return
        val filter = IntentFilter().apply {
            addAction(LocationForegroundService.ACTION_LOCATION_UPDATE)
            addAction(LocationForegroundService.ACTION_LOCATION_ERROR)
        }
        ContextCompat.registerReceiver(
            activity.applicationContext,
            locationReceiver,
            filter,
            ContextCompat.RECEIVER_NOT_EXPORTED
        )
        locationReceiverRegistered = true
    }

    private fun unregisterLocationReceiver() {
        if (!locationReceiverRegistered) return
        runCatching { activity.applicationContext.unregisterReceiver(locationReceiver) }
        locationReceiverRegistered = false
    }

    /**
     * 读取当前窗口安全区与 IME 高度（单位 CSS px，D-44）。
     *
     * Android 10 / WebView 91 上 `env(safe-area-inset-*)` 恒为 0、edge-to-edge 下
     * `visualViewport.height` 不随键盘收缩，前端需要原生 WindowInsets 兜底。
     * API < 30 上 `WindowInsetsCompat.Type.ime()` 可能返回 0，再用
     * `getWindowVisibleDisplayFrame` 减去系统栏高度估算 IME 高度。
     */
    @Command
    fun getViewportInsets(invoke: Invoke) {
        activity.runOnUiThread {
            val ret = JSObject()
            val density = activity.resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
            val rootView = activity.window.decorView
            val windowInsets = ViewCompat.getRootWindowInsets(rootView)
            if (windowInsets == null) {
                ret.put("top", 0.0)
                ret.put("bottom", 0.0)
                ret.put("left", 0.0)
                ret.put("right", 0.0)
                ret.put("ime", 0.0)
                invoke.resolve(ret)
                return@runOnUiThread
            }

            val systemBars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars())
            var imePx = windowInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            if (imePx <= 0) {
                val visible = Rect()
                rootView.getWindowVisibleDisplayFrame(visible)
                val hiddenPx = rootView.height - visible.bottom
                val fallbackPx = hiddenPx - systemBars.bottom
                if (fallbackPx > 0) {
                    imePx = fallbackPx
                }
            }

            ret.put("top", systemBars.top / density.toDouble())
            ret.put("bottom", systemBars.bottom / density.toDouble())
            ret.put("left", systemBars.left / density.toDouble())
            ret.put("right", systemBars.right / density.toDouble())
            ret.put("ime", imePx / density.toDouble())
            invoke.resolve(ret)
        }
    }

    /** 启动前台定位服务；无定位权限时记录 permission_denied 由快照返回给前端。 */
    @Command
    @Synchronized
    fun startGeolocationUpdates(invoke: Invoke) {
        val fine = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.ACCESS_FINE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.ACCESS_COARSE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        if (!fine && !coarse) {
            latestLocationJson = null
            latestLocationError = "permission_denied"
            invoke.resolve(JSObject())
            return
        }
        latestLocationError = null
        val started = runCatching {
            val intent = Intent(activity, LocationForegroundService::class.java).apply {
                action = LocationForegroundService.ACTION_START
            }
            ContextCompat.startForegroundService(activity, intent)
        }
        if (started.isFailure) {
            latestLocationError = "position_unavailable"
        }
        invoke.resolve(JSObject())
    }

    /**
     * 切换通话音频路由。
     *
     * WebView 自身无法切换听筒/扬声器：进入 MODE_IN_COMMUNICATION 后由 AudioManager
     * 控制输出设备；结束时恢复 MODE_NORMAL，避免影响后续媒体播放。
     */
    @Command
    @Synchronized
    @Suppress("DEPRECATION")
    fun setCallAudioRoute(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(CallAudioRouteArgs::class.java)
            val audioManager = activity.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            if (args.active) {
                audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
                audioManager.isSpeakerphoneOn = args.speakerOn
            } else {
                audioManager.isSpeakerphoneOn = false
                audioManager.mode = AudioManager.MODE_NORMAL
            }
            invoke.resolve(JSObject())
        } catch (error: Exception) {
            invoke.reject(error.message ?: "setCallAudioRoute failed")
        }
    }

    /** 停止前台定位服务并清空位置快照。 */
    @Command
    @Synchronized
    fun stopGeolocationUpdates(invoke: Invoke) {
        runCatching {
            activity.stopService(Intent(activity, LocationForegroundService::class.java))
        }
        latestLocationJson = null
        latestLocationError = null
        invoke.resolve(JSObject())
    }

    /**
     * 启动消息同步保活前台服务（登录进入主界面后调用）。
     *
     * D-01：应用不在前台（如通知权限弹窗刚关闭、应用已退后台）时调用
     * `startForegroundService`，Android 12+ 会在 `Service.startForeground` 抛
     * `ForegroundServiceStartNotAllowedException`；服务在 `startForeground` 成功前被销毁，
     * 系统再补抛 `ForegroundServiceDidNotStartInTimeException` 导致进程崩溃。
     * 这里在原生侧先判定前台状态，非前台直接返回 `started=false`，由前端回前台后（system-resumed）重试。
     */
    @Command
    @Synchronized
    fun startMessageKeepAlive(invoke: Invoke) {
        val ret = JSObject()
        if (!isAppInForeground()) {
            ret.put("started", false)
            ret.put("reason", "background")
            invoke.resolve(ret)
            return
        }
        val started = runCatching {
            val intent = Intent(activity, MessageSyncForegroundService::class.java).apply {
                action = MessageSyncForegroundService.ACTION_START
            }
            ContextCompat.startForegroundService(activity, intent)
        }
        ret.put("started", started.isSuccess)
        if (started.isFailure) {
            started.exceptionOrNull()?.let { ret.put("reason", it.javaClass.simpleName) }
        }
        invoke.resolve(ret)
    }

    /** 应用是否处于前台（有 resumed 的 Activity）；无法判定时保守返回 false，避免触发 FGS 限制崩溃。 */
    private fun isAppInForeground(): Boolean {
        if (activity.isFinishing || activity.isDestroyed) return false
        val am = activity.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return false
        val processInfo = am.runningAppProcesses?.firstOrNull { it.pid == Process.myPid() } ?: return false
        return processInfo.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }

    /** 停止消息同步保活前台服务（退出登录时调用）。 */
    @Command
    @Synchronized
    fun stopMessageKeepAlive(invoke: Invoke) {
        runCatching {
            activity.stopService(Intent(activity, MessageSyncForegroundService::class.java))
        }
        invoke.resolve(JSObject())
    }

    /** 返回前台定位服务最近一次位置或错误。 */
    @Command
    @Synchronized
    fun takeGeolocationSnapshot(invoke: Invoke) {
        val ret = JSObject()
        val payload = latestLocationJson
        if (payload != null) {
            runCatching { ret.put("position", JSObject(payload)) }
        }
        latestLocationError?.let { ret.put("error", it) }
        invoke.resolve(ret)
    }

    /**
     * 从通知点击产生的 Intent 中捕获通知 ID 与动作（K-46）。
     *
     * 通知插件的点击事件载荷里 `notification` 恒为 null（Android 端 `sourceJson` 未落到
     * `NotificationData`），JS 侧拿不到 `extra.roomId`。这里直接读 Activity Intent 上的
     * `NotificationId` / `NotificationUserAction`（主启动 Intent 同样会被冷启动读取），
     * 由前端据通知 ID 反查会话。
     */
    @Synchronized
    private fun captureNotificationTap(intent: Intent?) {
        if (intent == null || intent.action != Intent.ACTION_MAIN) {
            return
        }
        if (intent === lastCapturedIntent) {
            return
        }
        val notificationId = intent.getIntExtra(NOTIFICATION_ID_EXTRA, Int.MIN_VALUE)
        if (notificationId == Int.MIN_VALUE) {
            return
        }
        lastCapturedIntent = intent
        pendingNotificationId = notificationId
        pendingNotificationActionId = intent.getStringExtra(NOTIFICATION_ACTION_EXTRA)
    }

    /** 取走并清空原生侧待处理的系统通知点击事件。 */
    @Command
    fun takeNotificationTap(invoke: Invoke) {
        val ret = JSObject()
        synchronized(this) {
            val notificationId = pendingNotificationId
            if (notificationId != null) {
                ret.put("notificationId", notificationId)
                pendingNotificationActionId?.let { ret.put("actionId", it) }
                pendingNotificationId = null
                pendingNotificationActionId = null
            }
        }
        invoke.resolve(ret)
    }

    @Command
    fun ping(invoke: Invoke) {
        val args = invoke.parseArgs(PingArgs::class.java)

        val ret = JSObject()
        ret.put("value", implementation.pong(args.value ?: "default value :("))
        invoke.resolve(ret)
    }

    /**
     * 用 Android Keystore 中的 AES 密钥加密，返回 base64(iv || ciphertext)。
     *
     * IV 由系统在每次 ENCRYPT_MODE 初始化时随机生成，随密文一起返回，
     * 解密侧据此重建 GCMParameterSpec。
     */
    @Command
    fun keystoreEncrypt(invoke: Invoke) {
        val args = invoke.parseArgs(KeystoreEncryptArgs::class.java)
        val plaintext = args.plaintext
        if (plaintext == null) {
            invoke.reject("plaintext is required")
            return
        }
        try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, obtainSecretKey())
            val iv = cipher.iv
            val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
            val combined = ByteArray(iv.size + ciphertext.size)
            System.arraycopy(iv, 0, combined, 0, iv.size)
            System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)

            val ret = JSObject()
            ret.put("payload", Base64.encodeToString(combined, Base64.NO_WRAP))
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject("android keystore encrypt failed: ${e.message}")
        }
    }

    /** 解密 [keystoreEncrypt] 产出的 base64(iv || ciphertext)，返回明文。 */
    @Command
    fun keystoreDecrypt(invoke: Invoke) {
        val args = invoke.parseArgs(KeystoreDecryptArgs::class.java)
        val payload = args.payload
        if (payload == null) {
            invoke.reject("payload is required")
            return
        }
        try {
            val combined = Base64.decode(payload, Base64.NO_WRAP)
            if (combined.size <= GCM_IV_BYTES) {
                invoke.reject("android keystore payload is too short")
                return
            }
            val iv = combined.copyOfRange(0, GCM_IV_BYTES)
            val ciphertext = combined.copyOfRange(GCM_IV_BYTES, combined.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, obtainSecretKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
            val plaintext = cipher.doFinal(ciphertext)

            val ret = JSObject()
            ret.put("payload", String(plaintext, Charsets.UTF_8))
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject("android keystore decrypt failed: ${e.message}")
        }
    }

    /**
     * 获取或生成设备身份硬件密钥（Android Keystore EC P-256，私钥不可导出）。
     *
     * 返回 base64 编码的未压缩公钥点（0x04 || X || Y，共 65 字节），
     * Rust 侧据此派生规范化 JWK 与 key_id；私钥永远不离开 Keystore。
     */
    @Command
    @Synchronized
    fun deviceIdentityEnsureKey(invoke: Invoke) {
        try {
            val keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            var entry = keyStore.getEntry(DEVICE_IDENTITY_KEY_ALIAS, null) as? KeyStore.PrivateKeyEntry
            if (entry == null) {
                val generator =
                    KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE_PROVIDER)
                generator.initialize(
                    KeyGenParameterSpec.Builder(
                        DEVICE_IDENTITY_KEY_ALIAS,
                        KeyProperties.PURPOSE_SIGN
                    )
                        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                        .setDigests(KeyProperties.DIGEST_SHA256)
                        .setUserAuthenticationRequired(false)
                        .build()
                )
                generator.generateKeyPair()
                entry = keyStore.getEntry(DEVICE_IDENTITY_KEY_ALIAS, null) as? KeyStore.PrivateKeyEntry
                    ?: throw IllegalStateException("generated device identity key is missing")
            }
            val publicKey = entry.certificate.publicKey as? ECPublicKey
                ?: throw IllegalStateException("device identity key is not an EC key")
            val point = ByteArray(P256_UNCOMPRESSED_POINT_BYTES)
            point[0] = 0x04
            System.arraycopy(
                fixedLengthUnsigned(publicKey.w.affineX, P256_COORDINATE_BYTES),
                0,
                point,
                1,
                P256_COORDINATE_BYTES
            )
            System.arraycopy(
                fixedLengthUnsigned(publicKey.w.affineY, P256_COORDINATE_BYTES),
                0,
                point,
                1 + P256_COORDINATE_BYTES,
                P256_COORDINATE_BYTES
            )
            val ret = JSObject()
            ret.put("publicKey", Base64.encodeToString(point, Base64.NO_WRAP))
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject("android keystore device identity key failed: ${e.message}")
        }
    }

    /** 用 Android Keystore 中的设备身份私钥签名，返回 base64 编码的 DER ECDSA 签名。 */
    @Command
    @Synchronized
    fun deviceIdentitySign(invoke: Invoke) {
        val args = invoke.parseArgs(DeviceIdentitySignArgs::class.java)
        val message = args.message
        if (message == null) {
            invoke.reject("message is required")
            return
        }
        try {
            val keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            val privateKey =
                (keyStore.getEntry(DEVICE_IDENTITY_KEY_ALIAS, null) as? KeyStore.PrivateKeyEntry)
                    ?.privateKey
                    ?: throw IllegalStateException("device identity key not found")
            val messageBytes = Base64.decode(message, Base64.NO_WRAP)
            val signer = Signature.getInstance("SHA256withECDSA")
            signer.initSign(privateKey)
            signer.update(messageBytes)
            val ret = JSObject()
            ret.put("signature", Base64.encodeToString(signer.sign(), Base64.NO_WRAP))
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject("android keystore device identity sign failed: ${e.message}")
        }
    }

    /** 删除设备身份硬件密钥（服务端吊销后重置安装身份）。 */
    @Command
    @Synchronized
    fun deviceIdentityDeleteKey(invoke: Invoke) {
        try {
            val keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            if (keyStore.containsAlias(DEVICE_IDENTITY_KEY_ALIAS)) {
                keyStore.deleteEntry(DEVICE_IDENTITY_KEY_ALIAS)
            }
            val ret = JSObject()
            ret.put("ok", true)
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject("android keystore device identity delete failed: ${e.message}")
        }
    }

    /** BigInteger 坐标转固定长度无符号大端字节（不足左侧补零，多余的仅允许符号零字节）。 */
    private fun fixedLengthUnsigned(value: BigInteger, length: Int): ByteArray {
        val raw = value.toByteArray()
        if (raw.size == length) return raw
        val out = ByteArray(length)
        if (raw.size > length) {
            val offset = raw.size - length
            for (index in 0 until offset) {
                if (raw[index].toInt() != 0) {
                    throw IllegalStateException("device identity coordinate exceeds $length bytes")
                }
            }
            System.arraycopy(raw, offset, out, 0, length)
            return out
        }
        System.arraycopy(raw, 0, out, length - raw.size, raw.size)
        return out
    }

    /**
     * 采集应用证明凭证（Play Integrity 经典 API 完整性令牌）。
     *
     * nonce 为 Rust 侧本次挑战（base64url）；云项目号读取自应用资源
     * `play_integrity_cloud_project_number`，未配置时拒绝，由 Rust 侧降级为 8 行签名。
     */
    @Command
    fun clientAttestation(invoke: Invoke) {
        val args = invoke.parseArgs(ClientAttestationArgs::class.java)
        val nonce = args.nonce?.trim()
        if (nonce.isNullOrEmpty()) {
            invoke.reject("nonce is required")
            return
        }
        val projectNumber = readPlayIntegrityProjectNumber()
        if (projectNumber <= 0L) {
            invoke.reject("play integrity cloud project number is not configured")
            return
        }
        try {
            val manager = IntegrityManagerFactory.create(activity.applicationContext)
            val request = IntegrityTokenRequest.builder()
                .setCloudProjectNumber(projectNumber)
                .setNonce(nonce)
                .build()
            manager.requestIntegrityToken(request)
                .addOnSuccessListener { tokenResponse ->
                    val ret = JSObject()
                    ret.put("attestation", tokenResponse.token())
                    invoke.resolve(ret)
                }
                .addOnFailureListener { error ->
                    invoke.reject("play integrity attestation failed: ${error.message}")
                }
        } catch (e: Exception) {
            invoke.reject("play integrity attestation failed: ${e.message}")
        }
    }

    /** 读取应用资源中的 Play Integrity 云项目号；未配置或非法返回 0。 */
    private fun readPlayIntegrityProjectNumber(): Long {
        val context = activity.applicationContext
        val resourceId = context.resources.getIdentifier(
            "play_integrity_cloud_project_number",
            "string",
            context.packageName
        )
        if (resourceId == 0) return 0L
        return context.getString(resourceId).trim().toLongOrNull() ?: 0L
    }

    /** 取出（必要时生成）Keystore 中的 AES-256 密钥。 */
    @Synchronized
    private fun obtainSecretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        (keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return generator.generateKey()
    }
}
