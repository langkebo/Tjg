import { storeToRefs } from 'pinia'
import type { Ref } from 'vue'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { useI18nGlobal } from '@/services/i18n'
import { type LocationData, matrixLocationService } from '@/services/matrix/media/MatrixLocationService'
import { useLocationStore } from '@/stores/domains/chat/location'
import { getGeolocationErrorCode } from '@/utils/geolocationAdapter'
import { createLogger } from '@/utils/Logger'

interface Options {
  currentSessionRoomId: Ref<string>
}

/**
 * 输入区的实时位置共享（Beacon）开始/停止能力。
 */
export const useMsgInputLocationShare = ({ currentSessionRoomId }: Options) => {
  const logger = createLogger('MsgInput')
  const { t } = useI18nGlobal()
  const { showFeedback } = useActionFeedback()
  const locationStore = useLocationStore()
  const { sharing } = storeToRefs(locationStore)

  const stopSharing = async () => {
    const roomId = currentSessionRoomId.value
    const ownLiveBeaconIds = locationStore.ownLiveBeaconIds ?? []
    // 优先停止当前房间内自己的信标；恢复后的信标同样可停止，避免误停他人信标
    const liveBeaconId =
      ownLiveBeaconIds.find((id) => locationStore.activeBeacons.get(id)?.roomId === roomId) ??
      ownLiveBeaconIds[0] ??
      Array.from(locationStore.activeBeacons.entries()).find(([, beacon]) => beacon.isLive)?.[0]
    if (!liveBeaconId) return

    try {
      await locationStore.stopLiveShare(liveBeaconId)
      showFeedback(t('message.beacon.stop_success'), 'success')
    } catch (error) {
      logger.error('Failed to stop Beacon:', error)
      showFeedback(t('message.beacon.stop_failed'), 'error')
    }
  }

  /** 将定位失败映射为可读的本地化错误信息（权限拒绝/位置不可用/超时） */
  const resolveLocationError = (error: unknown): string => {
    switch (getGeolocationErrorCode(error)) {
      case 1:
        return t('message.location.hook.permission_denied')
      case 2:
        return t('message.location.hook.position_unavailable')
      case 3:
        return t('message.location.hook.timeout')
      default:
        return t('message.beacon.failed')
    }
  }

  const handleBeaconClick = async () => {
    if (!currentSessionRoomId.value) return

    // 已在共享中：再次点击工具栏按钮即「停止共享」
    if (sharing.value) {
      await stopSharing()
      return
    }

    // 定位不可用（含系统权限被拒绝）时不得开启共享，否则会写入无位置的 beacon_info
    let initialLocation: LocationData
    try {
      initialLocation = await matrixLocationService.getCurrentPosition()
    } catch (error) {
      logger.error('Failed to obtain location before starting Beacon:', error)
      showFeedback(resolveLocationError(error), 'error')
      return
    }

    try {
      await locationStore.startLiveShare(
        currentSessionRoomId.value,
        t('chat.beacon.live_location'),
        undefined,
        initialLocation
      )
      showFeedback(t('message.beacon.started'), 'success')
    } catch (error) {
      logger.error('Failed to start Beacon:', error)
      showFeedback(t('message.beacon.failed'), 'error')
    }
  }

  return { sharing, handleBeaconClick }
}
