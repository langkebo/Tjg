/**
 * 登录重入锁（模块级）：桌面端按钮点击 + 回车键、自动登录 + 手动重试都可能并发触发。
 * 放在模块级而非 composable 内，确保不同组件实例之间也互斥。
 */
let loginInFlight = false

/** 是否有登录流程正在进行 */
export const isLoginInFlight = () => loginInFlight

/** 更新登录流程进行中状态 */
export const setLoginInFlight = (value: boolean) => {
  loginInFlight = value
}
