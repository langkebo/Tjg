import { resolveMatrixRuntimeEndpointConfig } from '@/services/backend/config'
import { useI18nGlobal } from '@/services/i18n'
import { matrixWorkerHost } from '@/services/matrix/MatrixWorkerHost'
import { getRuntimeAwareFetch } from '@/services/matrix/network/runtimeFetch'
import { type IClientWellKnown, initializeManagerExtensions } from '@/services/matrix/sdk'
import { matrixClientService } from '../MatrixClientService'
import { MATRIX_PATHS, PREFIX_CLIENT } from '../paths'
import { logger, normalizeSdkMatrixError } from './authErrors'
import {
  buildRegisterAuth,
  createTemporaryMatrixClient,
  generateClientSecret,
  type MatrixEmailTokenPurpose,
  type MatrixLoginResult,
  type MatrixRegisterResult,
  type MatrixRequestedEmailTokenResult,
  withClientSecret
} from './authHelpers'
import * as captchaApi from './MatrixAuthCaptcha'
import * as passwordApi from './MatrixAuthPassword'

// 类型再导出：保持对外 API 不变（useSessionActions 等仍从此处导入类型）
export type { MatrixRegisterResult, MatrixRequestedEmailTokenResult } from './authHelpers'

/** 邮箱令牌提交结果（SDK `AccountManager.submitEmailToken` 响应）。 */
export interface SubmitEmailTokenResponse {
  success: boolean
}

/**
 * Matrix 认证服务（facade）。
 *
 * 主文件仅承载核心登录/注册/会话流程；验证码、密码重置子领域
 * 通过类属性委托到 `MatrixAuthCaptcha` / `MatrixAuthPassword`。
 * 辅助函数与错误归一化分别在 `authHelpers` / `authErrors` 中。
 */
export class MatrixAuthService {
  private static generateClientSecret(): string {
    return generateClientSecret()
  }

  // ===== Captcha / Password — 委托到拆分模块 =====
  static readonly sendCaptcha = captchaApi.sendCaptcha
  static readonly startRegistrationSession = captchaApi.startRegistrationSession
  static readonly verifyCaptcha = captchaApi.verifyCaptcha
  static readonly getCaptchaStatus = captchaApi.getCaptchaStatus
  static readonly cleanupExpiredCaptchas = captchaApi.cleanupExpiredCaptchas

  static readonly requestPasswordEmailToken = passwordApi.requestPasswordEmailToken
  static readonly forgetPassword = passwordApi.forgetPassword
  static readonly resetPassword = passwordApi.resetPassword

  // ===== 核心登录 / 注册 =====

  /**
   * @throws {MatrixError} M_FORBIDDEN — invalid credentials
   * @throws {MatrixError} M_USER_DEACTIVATED — account deactivated
   * @throws {MatrixError} M_LIMIT_EXCEEDED — rate limited, retry after `retry_after_ms`
   */
  static async login(
    username: string,
    password: string,
    deviceId?: string,
    deviceName?: string
  ): Promise<MatrixLoginResult> {
    if (matrixClientService.getClient()) {
      const result = await matrixClientService.login(username, password, deviceName)
      if (!result.success || !result.userId || !result.accessToken) {
        throw new Error(result.error || 'Matrix 登录失败')
      }
      return {
        user_id: result.userId,
        access_token: result.accessToken,
        device_id: result.deviceId || deviceId || ''
      }
    }

    try {
      return await createTemporaryMatrixClient().loginRequest({
        type: 'm.login.password',
        user: username,
        password,
        ...(deviceId !== undefined ? { device_id: deviceId } : {}),
        ...(deviceName !== undefined ? { initial_display_name: deviceName } : {})
      })
    } catch (err) {
      logger.warn(`登录失败: ${err instanceof Error ? err.message : String(err)}`)
      throw normalizeSdkMatrixError(err, '登录失败')
    }
  }

  static async register(
    username: string,
    password: string,
    session?: string,
    authType?: string,
    authToken?: string,
    clientSecret?: string
  ): Promise<MatrixRegisterResult> {
    const auth = buildRegisterAuth(session, authType, authToken, clientSecret)
    try {
      return await createTemporaryMatrixClient().registerRequest({
        type: 'm.login.dummy',
        username,
        password,
        initial_device_display_name: 'Tjg Desktop',
        ...(session !== undefined ? { session } : {}),
        ...(auth !== undefined ? { auth } : {})
      })
    } catch (err) {
      logger.warn(`注册失败: ${err instanceof Error ? err.message : String(err)}`)
      throw normalizeSdkMatrixError(err, '注册失败')
    }
  }

  static async requestEmailToken(
    email: string,
    sendAttempt: number = 1,
    clientSecret?: string
  ): Promise<MatrixRequestedEmailTokenResult> {
    const resolvedClientSecret = clientSecret || MatrixAuthService.generateClientSecret()
    try {
      const result = await createTemporaryMatrixClient().requestRegisterEmailToken(
        email,
        resolvedClientSecret,
        sendAttempt
      )
      return withClientSecret(result, resolvedClientSecret)
    } catch (err) {
      logger.warn(`请求邮箱令牌失败: ${err instanceof Error ? err.message : String(err)}`)
      throw normalizeSdkMatrixError(err, '请求邮箱令牌失败')
    }
  }

  static async submitEmailToken(
    token: string,
    clientSecret: string,
    sid: string,
    purpose: MatrixEmailTokenPurpose = 'register'
  ): Promise<SubmitEmailTokenResponse> {
    // 后端三条 submitToken 路径挂同一个处理器（assembly.rs::submit_email_token），
    // SDK 的 `submitEmailToken(..., scope)` 已覆盖 register/password/threepid。
    // 此前 Tjg 为 `password_reset` 自建 `matrixSubmitEmailToken` 直连路径 —— 那是重复实现，
    // 已随 SDK 补齐 scope 一起删除。
    const scope = purpose === 'password_reset' ? 'password' : 'register'
    try {
      return await createTemporaryMatrixClient().getAccountManager().submitEmailToken(sid, clientSecret, token, scope)
    } catch (err) {
      logger.warn(`提交邮箱令牌失败: ${err instanceof Error ? err.message : String(err)}`)
      throw normalizeSdkMatrixError(err, '提交邮箱令牌失败')
    }
  }

  // ===== 会话 / 账户 =====

  /**
   * @throws {MatrixError} M_FORBIDDEN — invalid credentials
   * @throws {MatrixError} M_USER_DEACTIVATED — account deactivated
   * @throws {MatrixError} M_LIMIT_EXCEEDED — rate limited, retry after `retry_after_ms`
   */
  static async whoami(): Promise<{ userId: string; deviceId?: string | undefined }> {
    const client = matrixClientService.getClient()
    if (!client) {
      throw new Error(useI18nGlobal().t('matrix_error.common.client_not_initialized'))
    }

    try {
      const result = await client.whoami()
      return {
        userId: result.user_id ?? '',
        deviceId: result.device_id
      }
    } catch (err) {
      throw normalizeSdkMatrixError(err, '获取账户信息失败')
    }
  }

  static async isUsernameAvailable(username: string): Promise<boolean> {
    try {
      const result = await createTemporaryMatrixClient().isUsernameAvailable(username)
      return result.available ?? false
    } catch (err) {
      const matrixErr = err as { errcode?: string }
      if (matrixErr.errcode === 'M_USER_IN_USE') {
        return false
      }
      throw normalizeSdkMatrixError(err, '检查用户名可用性失败')
    }
  }

  static async getLoginFlows(): Promise<Array<{ type: string; [key: string]: unknown }>> {
    if (matrixWorkerHost.isStarted) {
      try {
        const { homeserverUrl } = resolveMatrixRuntimeEndpointConfig()
        const result = await matrixWorkerHost.getLoginFlows(homeserverUrl)
        return result.flows ?? []
      } catch (err) {
        // Worker 中浏览器 fetch 对自签名 HTTPS 可能失败，回退到主线程
        logger.info(`[MatrixAuth] Worker 获取登录流失败，回退到主线程: ${err}`)
      }
    }
    // 确保 SDK Manager 扩展已加载（尤其是 getAccountManager），避免临时客户端缺少原型方法
    try {
      await initializeManagerExtensions()
    } catch {
      // 初始化失败时忽略，loginFlows 可能仍可用
    }
    try {
      const result = await createTemporaryMatrixClient().loginFlows()
      return (result.flows ?? []) as Array<{ type: string; [key: string]: unknown }>
    } catch (err) {
      throw normalizeSdkMatrixError(err, '获取登录流程失败')
    }
  }

  /**
   * 探测服务端是否支持访客（guest）注册。
   *
   * 走 SDK `GuestManager.getGuestInfoFromServer()`（GET /account/guest）：
   * 未鉴权客户端访问该端点时返回 401 系列错误即代表端点存在；
   * `M_UNRECOGNIZED` / 404 代表服务端未实现，应隐藏入口而不是渲染死按钮。
   * 探测失败不抛出，登录页据此决定是否渲染「以访客身份继续」。
   */
  static async getGuestSupport(): Promise<boolean> {
    try {
      await initializeManagerExtensions()
    } catch {
      // 扩展初始化失败时仍尝试调用，失败会落到下方分类逻辑
    }

    try {
      const client = createTemporaryMatrixClient()
      const guestManager = client.getGuestManager?.()
      if (!guestManager) {
        return false
      }
      await guestManager.getGuestInfoFromServer()
      // 未鉴权探测能成功返回，说明端点存在
      return true
    } catch (err) {
      const matrixErr = err as { errcode?: string; httpStatus?: number }
      const errcode = matrixErr.errcode
      if (errcode === 'M_MISSING_TOKEN' || errcode === 'M_UNKNOWN_TOKEN') {
        return true
      }
      if (errcode === 'M_UNRECOGNIZED' || matrixErr.httpStatus === 404) {
        return false
      }
      if (errcode === 'M_FORBIDDEN' || matrixErr.httpStatus === 401 || matrixErr.httpStatus === 403) {
        return true
      }
      logger.info(`[MatrixAuth] 访客能力探测失败，按不支持处理: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }

  /**
   * 将当前访客账号升级为正式账号。
   *
   * @throws {MatrixError} 用户名为空、账号不是访客、用户名被占用或服务端拒绝时抛出
   */
  static async upgradeGuestAccount(
    username: string,
    password: string
  ): Promise<{ userId: string; accessToken: string }> {
    const client = matrixClientService.getClient()
    if (!client) {
      throw new Error(useI18nGlobal().t('matrix_error.common.client_not_initialized'))
    }

    try {
      const response = await client.getGuestManager().upgradeGuestAccountOnServer({ username, password })
      if (response.success === false || !response.user_id || !response.access_token) {
        throw new Error(useI18nGlobal().t('matrix_error.auth.guest_upgrade_failed'))
      }
      // 升级后服务端会返回新的 access token 与 user_id，客户端需立即切换，避免后续请求失败。
      // SDK 未提供 setUserId，但 credentials 是 public 字段：不重建 client 才能保留当前会话与数据。
      client.setAccessToken(response.access_token)
      client.credentials.userId = response.user_id
      client.setGuest(false)
      return { userId: response.user_id, accessToken: response.access_token }
    } catch (err) {
      throw normalizeSdkMatrixError(err, '访客账号升级失败')
    }
  }

  static async getRegisterFlows(): Promise<Array<{ type: string; stages?: string[]; [key: string]: unknown }>> {
    try {
      const result = await createTemporaryMatrixClient().registerRequest({})
      return (result as { flows?: Array<{ type: string; stages?: string[]; [key: string]: unknown }> }).flows ?? []
    } catch (err) {
      const matrixErr = err as {
        errcode?: string
        flows?: Array<{ type: string; stages?: string[]; [key: string]: unknown }>
      }
      if (matrixErr.flows) {
        return matrixErr.flows
      }
      throw normalizeSdkMatrixError(err, '获取注册流程失败')
    }
  }

  /**
   * @throws {MatrixError} M_FORBIDDEN — invalid credentials
   * @throws {MatrixError} M_USER_DEACTIVATED — account deactivated
   * @throws {MatrixError} M_LIMIT_EXCEEDED — rate limited, retry after `retry_after_ms`
   */
  static async logout(): Promise<void> {
    const client = matrixClientService.getClient()
    if (!client) {
      throw new Error(useI18nGlobal().t('matrix_error.common.client_not_initialized'))
    }

    try {
      await client.getAuthManager().logout()
    } catch (err) {
      throw normalizeSdkMatrixError(err, '登出失败')
    }
  }

  static async logoutAll(): Promise<void> {
    const client = matrixClientService.getClient()
    if (!client) {
      throw new Error(useI18nGlobal().t('matrix_error.common.client_not_initialized'))
    }

    try {
      await client.getAccountManager().logoutAll()
    } catch (err) {
      throw normalizeSdkMatrixError(err, '全局登出失败')
    }
  }

  static async getWellKnown(): Promise<IClientWellKnown> {
    const client = matrixClientService.getClient()
    if (!client) {
      throw new Error(useI18nGlobal().t('matrix_error.common.client_not_initialized'))
    }

    try {
      const homeserverUrl = client.getHomeserverUrl()
      // homeserver 可能带 `/_matrix/client` 尾缀（部分部署把 API 基址当 homeserver 存），先剥离再拼 well-known
      const trimmedUrl = homeserverUrl.endsWith('/') ? homeserverUrl.slice(0, -1) : homeserverUrl
      const baseUrl = trimmedUrl.endsWith(PREFIX_CLIENT) ? trimmedUrl.slice(0, -PREFIX_CLIENT.length) : trimmedUrl
      const response = await getRuntimeAwareFetch()(`${baseUrl}${MATRIX_PATHS.WELL_KNOWN.CLIENT}`)
      if (!response.ok) {
        return {}
      }
      return (await response.json()) as IClientWellKnown
    } catch (err) {
      // R-20: well-known is optional (相对合理), use warn not error
      logger.warn('fetchWellKnown failed:', err)
      return {}
    }
  }
}
