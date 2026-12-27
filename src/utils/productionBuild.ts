/**
 * 是否处于生产构建（`import.meta.env.PROD` 且不在测试运行器中）。
 *
 * 不能依赖 `import.meta.env.MODE !== 'test'`：`MODE` 由 `vite build --mode <name>` 决定，
 * `vite build --mode test` 会出现 `PROD=true` + `MODE=test`，从而把 fail-closed 关掉。
 * 这里改用测试运行器专有信号 `process.env.VITEST`：只有生产构建且不在测试运行器中才判定
 * 为生产；浏览器/WebView 中 `process` 不存在，生产构建恒按生产处理，构建 mode 无法关闭边界。
 * 单测模拟生产构建时需同时清除该信号（`vi.stubEnv('VITEST', '')`）。
 */
export function isProductionBuild(): boolean {
  const prod: unknown = import.meta.env.PROD
  const isProd = prod === true || prod === 'true'
  if (!isProd) return false
  return !(typeof process !== 'undefined' && Boolean(process.env.VITEST))
}
