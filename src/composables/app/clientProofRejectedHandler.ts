import { useActionFeedback } from '@/composables/common/useActionFeedback'
import { useMitt } from '@/composables/common/useMitt'
import { MittEnum } from '@/enums'
import { createLogger } from '@/utils/Logger'

const logger = createLogger('ClientProofRejected')

export interface ClientProofRejectedPayload {
  errcode?: string
  url?: string
}

/**
 * 注册客户端 Proof 拒绝提示。
 *
 * 服务端返回 `M_CLIENT_ATTESTATION_REQUIRED`（需要更新客户端/携带应用证明）或
 * `M_CLIENT_FORBIDDEN`（来源不受支持，如未开启平台证明的环境）时，按错误码表给出明确的
 * 升级/环境不受支持提示，而不是让调用方展示通用错误或静默失败（契约 §9）。
 */
export const registerClientProofRejectedHandler = (): void => {
  useMitt.on(
    MittEnum.CLIENT_PROOF_REJECTED,
    (payload?: ClientProofRejectedPayload) => {
      const errcode = payload?.errcode || 'M_CLIENT_FORBIDDEN'
      logger.warn(`客户端接入被拒绝（${errcode}），提示用户升级或检查运行环境`)
      const { showError } = useActionFeedback()
      showError(errcode, 'warning')
    },
    { global: true }
  )
}
