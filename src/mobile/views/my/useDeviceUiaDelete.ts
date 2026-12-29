import { showToast } from 'vant'
import { ref } from 'vue'
import { buildSessionUiaAuthData } from '@/services/matrix/crypto/crossSigningLoginCredential'
import type { AuthDict } from '@/types/matrix-extensions'
import type { Logger } from '@/utils/Logger'

type DeviceDeleteKind = 'single' | 'other'

interface UiaErrorLike {
  name?: string
  data?: { session?: string }
}

interface UseDeviceUiaDeleteOptions {
  t: (key: string) => string
  currentUserId: { value: string | null | undefined }
  deleteDevice: (deviceId: string, auth?: AuthDict) => Promise<void>
  deleteDevices: (deviceIds: string[], auth?: AuthDict) => Promise<void>
  logger: Logger
}

/** 删除登录设备的 UIA 密码重试流程（K-76）。 */
export function useDeviceUiaDelete(options: UseDeviceUiaDeleteOptions) {
  const { t, currentUserId, deleteDevice, deleteDevices, logger } = options

  /** K-76：删除设备需服务端 UIA（m.login.password）；保留待删除设备与 UIA session 供密码重试。 */
  const uiaDialogVisible = ref(false)
  const uiaPassword = ref('')
  const pendingDeleteIds = ref<string[]>([])
  const pendingDeleteKind = ref<DeviceDeleteKind>('other')
  const pendingUiaSession = ref<string | undefined>(undefined)

  function extractUiaData(error: unknown): { session?: string } | null {
    if (!error || typeof error !== 'object') return null
    const candidate = error as UiaErrorLike
    if (candidate.name !== 'UIAError') return null
    return candidate.data ?? {}
  }

  function buildPasswordAuth(password: string, session?: string): AuthDict {
    const userId = currentUserId.value
    return {
      type: 'm.login.password',
      password,
      ...(session ? { session } : {}),
      ...(userId ? { user: userId, identifier: { type: 'm.id.user', user: userId } } : {})
    }
  }

  function deleteSuccessKey(kind: DeviceDeleteKind): string {
    return kind === 'single' ? 'mobile_devices.logout_success' : 'mobile_devices.logout_other_success'
  }

  function deleteFailedKey(kind: DeviceDeleteKind): string {
    return kind === 'single' ? 'mobile_devices.logout_failed' : 'mobile_devices.logout_other_failed'
  }

  function resetUiaState(): void {
    uiaDialogVisible.value = false
    uiaPassword.value = ''
    pendingDeleteIds.value = []
    pendingUiaSession.value = undefined
    pendingDeleteKind.value = 'other'
  }

  async function executeDelete(deviceIds: string[], auth?: AuthDict): Promise<void> {
    if (deviceIds.length === 1) {
      if (auth) {
        await deleteDevice(deviceIds[0], auth)
      } else {
        await deleteDevice(deviceIds[0])
      }
      return
    }
    if (auth) {
      await deleteDevices(deviceIds, auth)
    } else {
      await deleteDevices(deviceIds)
    }
  }

  async function requestDeleteDevices(deviceIds: string[], kind: DeviceDeleteKind): Promise<void> {
    if (!deviceIds.length) return
    try {
      await executeDelete(deviceIds)
      showToast(t(deleteSuccessKey(kind)))
      return
    } catch (error) {
      const uia = extractUiaData(error)
      if (!uia) {
        logger.error('Failed to delete devices', error)
        showToast(t(deleteFailedKey(kind)))
        return
      }

      // 登录会话内保留了登录密码时，先自动完成 UIA 重试；不可用或失败再弹窗让用户输入密码。
      const sessionAuth = buildSessionUiaAuthData(currentUserId.value)
      if (sessionAuth && uia.session) {
        try {
          await executeDelete(deviceIds, { ...sessionAuth, session: uia.session })
          showToast(t(deleteSuccessKey(kind)))
          return
        } catch (retryError) {
          const retryUia = extractUiaData(retryError)
          if (!retryUia) {
            logger.error('Failed to delete devices after UIA retry', retryError)
            showToast(t(deleteFailedKey(kind)))
            return
          }
          pendingUiaSession.value = retryUia.session ?? uia.session
        }
      } else {
        pendingUiaSession.value = uia.session
      }

      pendingDeleteIds.value = deviceIds
      pendingDeleteKind.value = kind
      uiaPassword.value = ''
      uiaDialogVisible.value = true
    }
  }

  async function submitUiaPassword(): Promise<boolean> {
    const deviceIds = pendingDeleteIds.value
    if (!deviceIds.length) {
      resetUiaState()
      return true
    }
    if (!uiaPassword.value) {
      showToast(t('mobile_devices.uia_password_empty'))
      return false
    }

    const kind = pendingDeleteKind.value
    try {
      await executeDelete(deviceIds, buildPasswordAuth(uiaPassword.value, pendingUiaSession.value))
      showToast(t(deleteSuccessKey(kind)))
      resetUiaState()
      return true
    } catch (error) {
      const uia = extractUiaData(error)
      if (uia) {
        pendingUiaSession.value = uia.session ?? pendingUiaSession.value
        showToast(t('mobile_devices.uia_password_incorrect'))
        return false
      }
      logger.error('Failed to delete devices with UIA password', error)
      showToast(t(deleteFailedKey(kind)))
      resetUiaState()
      return true
    }
  }

  async function handleUiaDialogBeforeClose(action: string): Promise<boolean> {
    if (action !== 'confirm') {
      resetUiaState()
      return true
    }
    return await submitUiaPassword()
  }

  return {
    uiaDialogVisible,
    uiaPassword,
    pendingDeleteIds,
    pendingDeleteKind,
    pendingUiaSession,
    requestDeleteDevices,
    resetUiaState,
    submitUiaPassword,
    handleUiaDialogBeforeClose
  }
}
