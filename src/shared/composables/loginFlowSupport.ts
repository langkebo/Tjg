import { type Ref, ref } from 'vue'
import { PASSWORD_LOGIN_FLOW, resolveRenderableLoginFlowTypes } from '@/composables/user/useAuthFlows'
import { MatrixAuthService } from '@/services/matrix/auth/MatrixAuthService'
import type { UserInfoType } from '@/services/types'

export interface LoginFlowSupport {
  /** 当前服务器是否支持客户端唯一实现的密码登录 flow */
  passwordLoginSupported: Ref<boolean>
  /** 不支持密码登录时的展示文案；正常或兜底时为 null */
  passwordLoginNotice: Ref<string | null>
  loadLoginFlowTypes: () => Promise<void>
}

/**
 * 读取服务端 `/login` flows 并判定密码登录是否可渲染。
 *
 * - 服务端明确声明 flows 但不含 `m.login.password`：标记不支持并禁用提交；
 * - flows 请求失败（离线/端点异常）或未声明：保留密码登录兜底，不阻断登录。
 *
 * 不在创建时自动请求：`useLoginFlow` 也被布局/锁屏等非登录场景实例化，
 * 由登录页显式调用 `loadLoginFlowTypes()` 触发探测。
 */
export function useLoginFlowSupport(unsupportedMessage: () => string): LoginFlowSupport {
  const passwordLoginSupported = ref(true)
  const passwordLoginNotice = ref<string | null>(null)

  const loadLoginFlowTypes = async (): Promise<void> => {
    try {
      const flowTypes = await MatrixAuthService.getLoginFlowTypes()
      const supported = resolveRenderableLoginFlowTypes(flowTypes).includes(PASSWORD_LOGIN_FLOW)
      passwordLoginSupported.value = supported
      passwordLoginNotice.value = supported ? null : unsupportedMessage()
    } catch {
      passwordLoginSupported.value = true
      passwordLoginNotice.value = null
    }
  }

  return { passwordLoginSupported, passwordLoginNotice, loadLoginFlowTypes }
}

/** 账号归一化：去掉 `@` 前缀与 `:server` 后缀，忽略大小写后比较。 */
export function normalizeAccount(value?: string | null): string {
  return (value ?? '').trim().replace(/^@/, '').split(':')[0].toLowerCase()
}

/** 当前表单账号是否仍与历史填充来源属于同一账号。 */
export function isHistoryFillInUseForSource(
  source: { account: string; uid: string } | null,
  account?: string | null
): boolean {
  const typed = normalizeAccount(account)
  if (!source || !typed) return false
  return typed === normalizeAccount(source.account) || typed === normalizeAccount(source.uid)
}

interface LoginFormInfo {
  account: string
  password: string
  avatar: string
  name: string
  uid: string
}

interface LoginHistorySelection {
  account?: string
  password?: string
  avatar?: string
  name?: string
  uid?: string
}

export function useLoginHistoryActions(options: {
  info: Ref<LoginFormInfo>
  historyFillSource: Ref<{ account: string; uid: string } | null>
  loginHistoriesStore: { removeLoginHistory: (item: UserInfoType) => void }
}) {
  const { info, historyFillSource, loginHistoriesStore } = options
  const selectAccount = (item: LoginHistorySelection) => {
    info.value.account = item.account || ''
    info.value.password = item.password || ''
    info.value.avatar = item.avatar || ''
    info.value.name = item.name || ''
    info.value.uid = item.uid || ''
    historyFillSource.value = { account: item.account || '', uid: item.uid || '' }
  }

  const deleteAccountHistory = (item: UserInfoType) => {
    loginHistoriesStore.removeLoginHistory(item)
    info.value.account = ''
    info.value.password = ''
    info.value.avatar = ''
    info.value.name = ''
    info.value.uid = ''
    historyFillSource.value = null
  }

  return { selectAccount, deleteAccountHistory }
}
