/**
 * E2EE 引导向导的纯步骤判断逻辑（与组件解耦，便于测试与文件行数控制）。
 */
export type BootstrapStepResult = 'idle' | 'success' | 'error'

/** 当前步骤是否可以点击「下一步」继续 */
export function canProceedBootstrapStep(step: number, result: BootstrapStepResult, hasPassword: boolean): boolean {
  if (step === 0) return true
  if (result === 'success') return true
  if (step === 1 && result === 'idle' && hasPassword) return true
  if (step === 2 && result === 'idle') return true
  if (step === 3 && result === 'idle') return true
  return false
}

/** 当前步骤「下一步」按钮展示的 i18n key */
export function bootstrapNextButtonLabelKey(step: number, result: BootstrapStepResult): string {
  if (step === 0) return 'encryption.bootstrap.start'
  if (result === 'success' && step === 4) return 'encryption.bootstrap.complete'
  if (result === 'success') return 'encryption.bootstrap.next'
  if (step === 1) return 'encryption.bootstrap.setup_cross_signing'
  if (step === 2) return 'encryption.bootstrap.setup_key_backup'
  if (step === 3) return 'encryption.bootstrap.setup_secure_backup'
  return 'encryption.bootstrap.next'
}
