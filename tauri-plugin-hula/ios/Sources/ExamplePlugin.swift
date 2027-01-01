import Foundation
import AVFoundation
import DeviceCheck
import Security
import Tauri

class PingArgs: Decodable {
  let value: String?
}

class DeviceIdentitySignArgs: Decodable {
  let message: String?
}

class ClientAttestationArgs: Decodable {
  let nonce: String?
}

class CallAudioRouteArgs: Decodable {
  let active: Bool
  let speakerOn: Bool
}

class ExamplePlugin: Plugin {
  private static let deviceIdentityKeyTag = Data("com.tjg.pc.client-device-identity.v1".utf8)
  private static var callAudioActive = false

  @objc public func ping(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PingArgs.self)
    invoke.resolve(["value": args.value ?? ""])
  }

  /// 获取或生成设备身份硬件密钥（Secure Enclave EC P-256，私钥不可导出）。
  ///
  /// 返回 base64 编码的未压缩公钥点（0x04 || X || Y，共 65 字节），
  /// Rust 侧据此派生规范化 JWK 与 key_id；Secure Enclave 不可用时由 Rust 侧回退。
  @objc public func deviceIdentityEnsureKey(_ invoke: Invoke) throws {
    do {
      let key = try loadOrCreateDeviceIdentityKey()
      guard let publicKey = SecKeyCopyPublicKey(key) else {
        invoke.reject("secure enclave device identity public key is unavailable")
        return
      }
      var error: Unmanaged<CFError>?
      guard let representation = SecKeyCopyExternalRepresentation(publicKey, &error) as Data? else {
        invoke.reject(
          "secure enclave device identity public key export failed: "
            + deviceIdentityErrorDescription(error?.takeRetainedValue()))
        return
      }
      invoke.resolve(["publicKey": representation.base64EncodedString()])
    } catch {
      invoke.reject("secure enclave device identity key failed: \(error.localizedDescription)")
    }
  }

  /// 用 Secure Enclave 设备身份私钥签名，返回 base64 编码的 DER ECDSA 签名。
  @objc public func deviceIdentitySign(_ invoke: Invoke) throws {
    do {
      let args = try invoke.parseArgs(DeviceIdentitySignArgs.self)
      guard let messageBase64 = args.message,
        let message = Data(base64Encoded: messageBase64)
      else {
        invoke.reject("message is required")
        return
      }
      guard let key = loadDeviceIdentityKey() else {
        invoke.reject("secure enclave device identity key not found")
        return
      }
      var error: Unmanaged<CFError>?
      guard
        let signature = SecKeyCreateSignature(
          key,
          SecKeyAlgorithm.ecdsaSignatureMessageX962SHA256,
          message as CFData,
          &error
        ) as Data?
      else {
        invoke.reject(
          "secure enclave device identity sign failed: "
            + deviceIdentityErrorDescription(error?.takeRetainedValue()))
        return
      }
      invoke.resolve(["signature": signature.base64EncodedString()])
    } catch {
      invoke.reject("secure enclave device identity sign failed: \(error.localizedDescription)")
    }
  }

  /// 删除设备身份硬件密钥（服务端吊销后重置安装身份）。
  @objc public func deviceIdentityDeleteKey(_ invoke: Invoke) throws {
    let query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrApplicationTag as String: ExamplePlugin.deviceIdentityKeyTag,
    ]
    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      invoke.reject("secure enclave device identity delete failed: OSStatus \(status)")
      return
    }
    invoke.resolve(["ok": true])
  }

  /// 采集应用证明凭证（DeviceCheck 设备令牌）。
  ///
  /// nonce 由 Rust 侧生成（DeviceCheck 令牌不绑定挑战），返回 base64 设备令牌，
  /// 由 Rust 侧纳入 Proof 第 9 行摘要；平台不支持时拒绝，由 Rust 侧降级为 8 行签名。
  @objc public func clientAttestation(_ invoke: Invoke) throws {
    let _ = try invoke.parseArgs(ClientAttestationArgs.self)
    guard DCDevice.current.isSupported else {
      invoke.reject("devicecheck is not supported on this device")
      return
    }
    DCDevice.current.generateToken { data, error in
      guard let data = data else {
        invoke.reject(
          "devicecheck attestation failed: "
            + (error?.localizedDescription ?? "unknown error"))
        return
      }
      invoke.resolve(["attestation": data.base64EncodedString()])
    }
  }

  /// 切换 iOS 通话音频路由。
  ///
  /// WebView 无法切换听筒/扬声器：通话激活时把共享 AVAudioSession 定为
  /// `playAndRecord/voiceChat`（不带 defaultToSpeaker，默认输出为听筒），
  /// 用户开启扬声器时再 `overrideOutputAudioPort(.speaker)`；退出通话恢复默认。
  @objc public func setCallAudioRoute(_ invoke: Invoke) throws {
    do {
      let args = try invoke.parseArgs(CallAudioRouteArgs.self)
      NSLog("[TjgAudio] request active=%@ speakerOn=%@", args.active ? "true" : "false", args.speakerOn ? "true" : "false")
      let session = AVAudioSession.sharedInstance()
      if args.active {
        if !ExamplePlugin.callAudioActive {
          try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth])
          try session.setActive(true)
          ExamplePlugin.callAudioActive = true
        }
        try session.overrideOutputAudioPort(args.speakerOn ? .speaker : .none)
      } else {
        try? session.overrideOutputAudioPort(.none)
        if ExamplePlugin.callAudioActive {
          try? session.setActive(false, options: [.notifyOthersOnDeactivation])
          ExamplePlugin.callAudioActive = false
        }
      }
      let outputs = session.currentRoute.outputs.map { $0.portType.rawValue }.joined(separator: ",")
      NSLog("[TjgAudio] route active=%@ speakerOn=%@ outputs=%@", args.active ? "true" : "false", args.speakerOn ? "true" : "false", outputs)
      invoke.resolve(["ok": true])
    } catch {
      NSLog("[TjgAudio] failed: %@", error.localizedDescription)
      invoke.reject("setCallAudioRoute failed: \(error.localizedDescription)")
    }
  }

  private func loadDeviceIdentityKey() -> SecKey? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrApplicationTag as String: ExamplePlugin.deviceIdentityKeyTag,
      kSecReturnRef as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let key = item else {
      return nil
    }
    return (key as! SecKey)
  }

  private func loadOrCreateDeviceIdentityKey() throws -> SecKey {
    if let existing = loadDeviceIdentityKey() {
      return existing
    }
    var accessError: Unmanaged<CFError>?
    guard
      let accessControl = SecAccessControlCreateWithFlags(
        nil,
        kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        .privateKeyUsage,
        &accessError
      )
    else {
      throw NSError(
        domain: NSOSStatusErrorDomain,
        code: Int(errSecNotAvailable),
        userInfo: [
          NSLocalizedDescriptionKey:
            "secure enclave access control failed: "
            + deviceIdentityErrorDescription(accessError?.takeRetainedValue())
        ]
      )
    }
    let attributes: [String: Any] = [
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits as String: 256,
      kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
      kSecPrivateKeyAttrs as String: [
        kSecAttrIsPermanent as String: true,
        kSecAttrApplicationTag as String: ExamplePlugin.deviceIdentityKeyTag,
        kSecAttrAccessControl as String: accessControl,
      ],
    ]
    var createError: Unmanaged<CFError>?
    guard
      let key = SecKeyCreateRandomKey(attributes as CFDictionary, &createError)
    else {
      throw NSError(
        domain: NSOSStatusErrorDomain,
        code: Int(errSecNotAvailable),
        userInfo: [
          NSLocalizedDescriptionKey:
            "secure enclave key creation failed: "
            + deviceIdentityErrorDescription(createError?.takeRetainedValue())
        ]
      )
    }
    return key
  }

  private func deviceIdentityErrorDescription(_ error: CFError?) -> String {
    guard let error = error else {
      return "unknown error"
    }
    return (error as Error).localizedDescription
  }
}

@_cdecl("init_plugin_hula")
func initPlugin() -> Plugin {
  return ExamplePlugin()
}
