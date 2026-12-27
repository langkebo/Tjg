import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  evaluateErrorCodeMatches,
  isExcludedSource,
  RULES,
  scanSourceText
} from '../../scripts/check-matrix-error-codes.mjs'

/**
 * 守卫单测：`check-matrix-error-codes`。
 *
 * 锁住「Matrix 错误语义只能读结构化字段」：message 文本子串匹配必须判红，
 * 非错误码的普通字符串检查与结构化 Helper 调用不得误报。
 */

describe('check-matrix-error-codes: scanSourceText', () => {
  it('识别 message.includes 匹配 Matrix errcode / HTTP 状态 / 原因短语', () => {
    const text = [
      "const a = msg.includes('M_ROOM_IN_USE')",
      "if (errMsg.includes('409')) {}",
      "if (err?.error?.includes('already')) {}",
      "if (message.includes('must be a member')) {}",
      "if (errMsg.includes('not initialized')) {}",
      "if (errMsg.includes('不可用')) {}"
    ].join('\n')

    const found = scanSourceText(text)

    expect(found['errcode-substring']).toEqual([1])
    expect(found['http-status-substring']).toEqual([2])
    expect(found['message-reason-substring']).toEqual([3, 4, 5, 6])
  })

  it('非错误码字符串检查不误报（传输错误 / 普通列表错误 / 路径判断）', () => {
    const text = [
      "if (message.includes('fetch failed')) {}",
      "if (message.includes('not found in list')) {}",
      'const url = path.includes("/")'
    ].join('\n')

    const found = scanSourceText(text)

    expect(found['errcode-substring']).toEqual([])
    expect(found['http-status-substring']).toEqual([])
    expect(found['message-reason-substring']).toEqual([])
  })

  it('结构化判定与等值比较不误报', () => {
    const text = [
      "if (err.errcode === 'M_FORBIDDEN') {}",
      "if (isMatrixErrcode(err, 'M_FORBIDDEN')) {}",
      'if (isHttpStatusError(err, 404)) {}',
      "if (isErrorReason(err, 'invite-only')) {}"
    ].join('\n')

    const found = scanSourceText(text)

    expect(found['errcode-substring']).toEqual([])
    expect(found['http-status-substring']).toEqual([])
    expect(found['message-reason-substring']).toEqual([])
  })

  it('测试/生成物路径被排除', () => {
    expect(isExcludedSource('src/a/b.test.ts')).toBe(true)
    expect(isExcludedSource('src/a/b.spec.ts')).toBe(true)
    expect(isExcludedSource('src/components/space/CreateSpacePane.vue')).toBe(false)
  })
})

describe('check-matrix-error-codes: evaluateErrorCodeMatches（合成源码）', () => {
  it('白名单外的 message 匹配 ⇒ 违规', () => {
    const result = evaluateErrorCodeMatches([
      { path: 'src/services/matrix/whatever.ts', content: "if (err.message.includes('M_FORBIDDEN')) {}" }
    ])

    expect(result.violations).toHaveLength(1)
    expect(result.violations[0]).toMatchObject({
      file: 'src/services/matrix/whatever.ts',
      ruleId: 'errcode-substring'
    })
  })

  it('白名单内的非 Matrix 文本检查不违规', () => {
    const result = evaluateErrorCodeMatches([
      { path: 'src/utils/PathUtil.ts', content: "if (message.includes('forbidden path')) {}" }
    ])

    expect(result.violations).toEqual([])
    expect(result.staleAllowlist).toEqual([])
  })

  it('扫不到白名单文件 ⇒ 报 stale（提醒删条目）', () => {
    const result = evaluateErrorCodeMatches([{ path: 'src/App.vue', content: 'const x = 1' }])
    const staleFiles = result.staleAllowlist.map((s) => s.file)

    expect(staleFiles.sort()).toEqual([...RULES['message-reason-substring'].allowlist.keys()].sort())
  })

  it('空输入不抛错、violations 为空（调用方靠基数断言拦「空扫」）', () => {
    const result = evaluateErrorCodeMatches([])
    expect(result.violations).toEqual([])
    expect(result.scannedFiles).toBe(0)
  })
})

describe('check-matrix-error-codes: 真实仓库自洽', () => {
  const repoRoot = join(__dirname, '..', '..')
  const srcRoot = join(repoRoot, 'src')
  const skipDirs = new Set(['node_modules', 'dist', 'coverage', '__tests__'])
  const sourceExt = /\.(ts|tsx|vue)$/

  function collectSources(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const stat = statSync(full)
      if (stat.isDirectory()) {
        if (!skipDirs.has(entry)) collectSources(full, out)
      } else if (sourceExt.test(entry)) {
        out.push(full)
      }
    }
    return out
  }

  it('白名单账实相符（无未登记违规，也无 stale 条目）', () => {
    const sources = [...RULES['message-reason-substring'].allowlist.keys()].map((rel) => ({
      path: rel,
      content: readFileSync(join(repoRoot, rel), 'utf8')
    }))

    const result = evaluateErrorCodeMatches(sources)

    expect(sources.length).toBeGreaterThanOrEqual(1)
    expect(result.violations).toEqual([])
    expect(result.staleAllowlist).toEqual([])
  })

  it('src/ 全量扫描无白名单外违规（避免测试绿灯掩盖守卫未真正扫描仓库）', () => {
    const sources = collectSources(srcRoot)
      .map((full) => ({
        path: full
          .slice(repoRoot.length + 1)
          .split('\\')
          .join('/'),
        content: readFileSync(full, 'utf8')
      }))
      .filter((source) => !isExcludedSource(source.path))

    const result = evaluateErrorCodeMatches(sources)

    expect(result.scannedFiles).toBeGreaterThanOrEqual(100)
    expect(result.violations).toEqual([])
    expect(result.staleAllowlist).toEqual([])
  })
})
