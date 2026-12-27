import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * pinia-persist-secrets 守护（Task 6）。
 *
 * 对 `src/stores/**` 下所有开启 persist 的 store 做静态扫描：若被持久化的 state 字段
 * 命中 `accessToken` / `refreshToken` / `password` / `proof` / `privateKey` / `secret`
 * 之一，立即失败，防止凭证或密钥材料被 pinia-plugin-persistedstate 写进 localStorage。
 *
 * 判据边界：
 * - 只扫描 `persist: true` 或 `persist: {...}` 的 store；`persist: false` 忽略；
 * - 有 `pick`（或旧版 `paths`）时只检查列出的字段（未列入的 state 不会落盘）；
 * - 嵌套对象字面量会递归下钻（如 `lockScreen.passwordHash`），字段名按去分隔符 +
 *   小写归一后做精确比对：`password` 命中，但 PBKDF2 verifier `passwordHash` 与
 *   设置分区 `secretChat` 不算明文口令/凭证字段（见 setting.ts 的既有持久化决策）。
 */

const REPO_ROOT = process.cwd()
const STORES_DIR = join(REPO_ROOT, 'src/stores')

const SENSITIVE_PERSIST_FIELDS = ['accessToken', 'refreshToken', 'password', 'proof', 'privateKey', 'secret'] as const
const SENSITIVE_NORMALIZED = new Set(SENSITIVE_PERSIST_FIELDS.map(normalizeFieldName))
const STATE_CREATOR_CALLEES = new Set([
  'ref',
  'shallowRef',
  'reactive',
  'shallowReactive',
  'customRef',
  'toRef',
  'toRefs'
])

interface StoreSource {
  file: string
  text: string
}

interface PersistedStoreFinding {
  file: string
  storeId: string
  fields: string[]
  sensitiveFields: string[]
}

type PropertyNode = ts.PropertyAssignment | ts.ShorthandPropertyAssignment

function normalizeFieldName(name: string): string {
  return name.replace(/[\s_-]/g, '').toLowerCase()
}

function isSensitiveFieldName(name: string): boolean {
  return SENSITIVE_NORMALIZED.has(normalizeFieldName(name))
}

function findSensitiveFields(fields: string[]): string[] {
  return fields.filter((field) => field.split('.').some(isSensitiveFieldName))
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function getPropertyNameText(name: ts.PropertyName | undefined): string | undefined {
  if (!name) return undefined
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text
  }
  if (ts.isComputedPropertyName(name)) {
    const expression = unwrapExpression(name.expression)
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
      return expression.text
    }
  }
  return undefined
}

function findObjectProperty(obj: ts.ObjectLiteralExpression, name: string): PropertyNode | undefined {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
    if (getPropertyNameText(prop.name) === name) return prop
  }
  return undefined
}

function getPropertyExpression(prop: PropertyNode): ts.Expression | undefined {
  return ts.isShorthandPropertyAssignment(prop) ? prop.name : unwrapExpression(prop.initializer)
}

function collectNestedFields(value: ts.Expression, path: string, out: string[]): void {
  const unwrapped = unwrapExpression(value)
  if (ts.isObjectLiteralExpression(unwrapped)) {
    collectObjectFields(unwrapped, path, out)
    return
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    for (const element of unwrapped.elements) {
      const item = unwrapExpression(element)
      if (ts.isObjectLiteralExpression(item)) {
        collectObjectFields(item, `${path}[]`, out)
      }
    }
  }
}

function collectObjectFields(obj: ts.ObjectLiteralExpression, prefix: string, out: string[]): void {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
    const name = getPropertyNameText(prop.name)
    if (!name) continue
    const path = prefix ? `${prefix}.${name}` : name
    out.push(path)
    if (ts.isPropertyAssignment(prop)) {
      collectNestedFields(prop.initializer, path, out)
    }
  }
}

function isPersistEnabled(expr: ts.Expression | undefined): boolean {
  if (!expr) return false
  const value = unwrapExpression(expr)
  if (value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword) return false
  if (ts.isIdentifier(value) && value.text === 'undefined') return false
  return true
}

function extractPickFields(persistObject: ts.ObjectLiteralExpression): string[] | undefined {
  const pickProp = findObjectProperty(persistObject, 'pick') ?? findObjectProperty(persistObject, 'paths')
  if (!pickProp) return undefined
  const expr = getPropertyExpression(pickProp)
  if (!expr) return undefined
  const value = unwrapExpression(expr)
  if (!ts.isArrayLiteralExpression(value)) return undefined
  const fields: string[] = []
  for (const element of value.elements) {
    const item = unwrapExpression(element)
    if (ts.isStringLiteral(item) || ts.isNoSubstitutionTemplateLiteral(item)) {
      fields.push(item.text)
    }
  }
  return fields
}

function getReturnedExpression(fn: ts.FunctionLikeDeclaration): ts.Expression | undefined {
  const body = fn.body
  if (!body) return undefined
  if (!ts.isBlock(body)) return unwrapExpression(body)
  for (const statement of body.statements) {
    if (ts.isReturnStatement(statement) && statement.expression) {
      return unwrapExpression(statement.expression)
    }
  }
  return undefined
}

function collectVariableInitializers(container: ts.Node, out: Map<string, ts.Expression>): void {
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      out.set(node.name.text, node.initializer)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(container, visit)
}

function getCalleeName(expr: ts.CallExpression): string | undefined {
  const callee = expr.expression
  if (ts.isIdentifier(callee)) return callee.text
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text
  return undefined
}

function isStateCreatorCall(expr: ts.Expression | undefined): expr is ts.CallExpression {
  if (!expr) return false
  const value = unwrapExpression(expr)
  return ts.isCallExpression(value) && STATE_CREATOR_CALLEES.has(getCalleeName(value) ?? '')
}

function collectStateCreatorFields(name: string, init: ts.Expression, out: string[]): void {
  out.push(name)
  const creator = unwrapExpression(init)
  if (!ts.isCallExpression(creator)) return
  const firstArg = creator.arguments[0]
  if (!firstArg) return
  const arg = unwrapExpression(firstArg)
  if (ts.isObjectLiteralExpression(arg)) collectObjectFields(arg, name, out)
}

function collectSetupStateFields(fn: ts.FunctionLikeDeclaration): string[] {
  const returned = getReturnedExpression(fn)
  if (!returned || !ts.isObjectLiteralExpression(returned)) return []
  const initializers = new Map<string, ts.Expression>()
  if (fn.body && ts.isBlock(fn.body)) collectVariableInitializers(fn.body, initializers)

  const fields: string[] = []
  for (const prop of returned.properties) {
    if (ts.isShorthandPropertyAssignment(prop)) {
      const name = getPropertyNameText(prop.name)
      const init = name ? initializers.get(name) : undefined
      if (name && isStateCreatorCall(init)) collectStateCreatorFields(name, init, fields)
      continue
    }
    if (!ts.isPropertyAssignment(prop)) continue
    const name = getPropertyNameText(prop.name)
    if (!name) continue
    const rawInit = unwrapExpression(prop.initializer)
    const init = ts.isIdentifier(rawInit) ? initializers.get(rawInit.text) : rawInit
    if (isStateCreatorCall(init)) collectStateCreatorFields(name, init, fields)
  }
  return fields
}

function collectOptionsStateFields(storeOptions: ts.ObjectLiteralExpression): string[] {
  const stateProp = findObjectProperty(storeOptions, 'state')
  const stateExpr = stateProp ? getPropertyExpression(stateProp) : undefined
  if (!stateExpr) return []
  const value = unwrapExpression(stateExpr)

  let stateObject: ts.ObjectLiteralExpression | undefined
  if (ts.isObjectLiteralExpression(value)) {
    stateObject = value
  } else if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
    const returned = getReturnedExpression(value)
    if (returned && ts.isObjectLiteralExpression(returned)) stateObject = returned
  }
  if (!stateObject) return []

  const fields: string[] = []
  collectObjectFields(stateObject, '', fields)
  return fields
}

function isDefineStoreCall(node: ts.CallExpression): boolean {
  const callee = node.expression
  if (ts.isIdentifier(callee)) return callee.text === 'defineStore'
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text === 'defineStore'
  return false
}

function analyzeDefineStoreCall(
  sf: ts.SourceFile,
  call: ts.CallExpression,
  file: string
): PersistedStoreFinding | null {
  const [idArg, secondArg, thirdArg] = call.arguments
  let storeId = '<unknown>'
  if (idArg) {
    storeId = ts.isStringLiteralLike(idArg) ? idArg.text : idArg.getText(sf)
  }

  let fields: string[] = []

  if (secondArg && ts.isObjectLiteralExpression(secondArg)) {
    const persistProp = findObjectProperty(secondArg, 'persist')
    const persistExpr = persistProp ? getPropertyExpression(persistProp) : undefined
    if (!isPersistEnabled(persistExpr)) return null
    const persistValue = unwrapExpression(persistExpr as ts.Expression)
    const picked = ts.isObjectLiteralExpression(persistValue) ? extractPickFields(persistValue) : undefined
    fields = picked ?? collectOptionsStateFields(secondArg)
  } else if (secondArg && (ts.isArrowFunction(secondArg) || ts.isFunctionExpression(secondArg))) {
    const options = thirdArg && ts.isObjectLiteralExpression(thirdArg) ? thirdArg : undefined
    const persistProp = options ? findObjectProperty(options, 'persist') : undefined
    const persistExpr = persistProp ? getPropertyExpression(persistProp) : undefined
    if (!isPersistEnabled(persistExpr)) return null
    const persistValue = unwrapExpression(persistExpr as ts.Expression)
    const picked = ts.isObjectLiteralExpression(persistValue) ? extractPickFields(persistValue) : undefined
    fields = picked ?? collectSetupStateFields(secondArg)
  } else {
    return null
  }

  return {
    file,
    storeId,
    fields,
    sensitiveFields: findSensitiveFields(fields)
  }
}

function scanStoreSources(sources: StoreSource[]): PersistedStoreFinding[] {
  const findings: PersistedStoreFinding[] = []
  for (const source of sources) {
    const sf = ts.createSourceFile(source.file, source.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isDefineStoreCall(node)) {
        const finding = analyzeDefineStoreCall(sf, node, source.file)
        if (finding) findings.push(finding)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return findings
}

function collectStoreFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue
      files.push(...collectStoreFiles(full))
      continue
    }
    if (!entry.endsWith('.ts')) continue
    if (/\.(test|spec|stories)\.ts$/.test(entry)) continue
    files.push(full)
  }
  return files
}

function scanInline(source: string): PersistedStoreFinding[] {
  return scanStoreSources([{ file: 'src/stores/__fixtures__/fixture.ts', text: source }])
}

const storeSources: StoreSource[] = collectStoreFiles(STORES_DIR).map((file) => ({
  file: relative(REPO_ROOT, file),
  text: readFileSync(file, 'utf-8')
}))
const persistedStores = scanStoreSources(storeSources)

describe('pinia-persist-secrets 守护', () => {
  it('扫描到所有 persist store（防空扫假绿）', () => {
    const files = new Set(persistedStores.map((store) => store.file))
    for (const expected of [
      'src/stores/domains/chat/matrix.ts',
      'src/stores/domains/chat/sessionUnread.ts',
      'src/stores/domains/chat/history.ts',
      'src/stores/domains/settings/setting.ts',
      'src/stores/domains/settings/plugins.ts',
      'src/stores/domains/settings/guide.ts',
      'src/stores/domains/settings/glassEffect.ts',
      'src/stores/domains/settings/menuTop.ts',
      'src/stores/domains/user/user.ts',
      'src/stores/domains/user/userStatus.ts',
      'src/stores/domains/user/loginHistory.ts'
    ]) {
      expect(files.has(expected), `未扫描到 persist store：${expected}`).toBe(true)
    }
  })

  it('src/stores/** 下任何 persist store 都不得持久化敏感字段', () => {
    const violations = persistedStores.filter((store) => store.sensitiveFields.length > 0)
    expect(violations, JSON.stringify(violations, null, 2)).toEqual([])
  })

  it('matrix store 的 pick 白名单被精确解析（accessToken 已移出持久化）', () => {
    const matrixStore = persistedStores.find((store) => store.file === 'src/stores/domains/chat/matrix.ts')
    expect(matrixStore?.fields).toEqual(['userId', 'deviceId', 'homeserverUrl', 'isGuest'])
    expect(matrixStore?.sensitiveFields).toEqual([])
  })

  it('setting store 仅持久化 PBKDF2 verifier（passwordHash），不算明文口令字段', () => {
    const settingStore = persistedStores.find((store) => store.file === 'src/stores/domains/settings/setting.ts')
    expect(settingStore?.fields).toContain('lockScreen.passwordHash')
    expect(settingStore?.fields).toContain('secretChat.passwordHash')
    expect(settingStore?.sensitiveFields).toEqual([])
  })
})

describe('pinia-persist-secrets 扫描器判据', () => {
  it('setup store 持久化的 ref 命中敏感字段即失败', () => {
    const findings = scanInline(`
      import { defineStore } from 'pinia'
      import { ref } from 'vue'
      export const useAuthStore = defineStore('auth', () => {
        const accessToken = ref('')
        const refreshToken = ref('')
        const setToken = () => {}
        return { accessToken, refreshToken, setToken }
      }, { persist: true })
    `)
    expect(findings).toHaveLength(1)
    expect(findings[0].sensitiveFields).toEqual(['accessToken', 'refreshToken'])
  })

  it('options store 的 state 命中全部敏感字段名即失败', () => {
    const findings = scanInline(`
      import { defineStore } from 'pinia'
      export const useAuthStore = defineStore('auth', {
        state: () => ({
          userId: 'u',
          accessToken: '',
          refreshToken: '',
          password: '',
          proof: '',
          privateKey: '',
          secret: ''
        }),
        persist: true
      })
    `)
    expect(findings).toHaveLength(1)
    expect(findings[0].sensitiveFields).toEqual(expect.arrayContaining([...SENSITIVE_PERSIST_FIELDS]))
  })

  it('嵌套字段与数组内对象的敏感字段同样命中', () => {
    const findings = scanInline(`
      import { defineStore } from 'pinia'
      export const useNestedStore = defineStore('nested', {
        state: () => ({
          credentials: { accessToken: '' },
          accounts: [{ secret: '' }],
          theme: 'light'
        }),
        persist: true
      })
    `)
    expect(findings).toHaveLength(1)
    expect(findings[0].sensitiveFields).toEqual(['credentials.accessToken', 'accounts[].secret'])
  })

  it('pick 白名单里的点分路径命中敏感字段即失败', () => {
    const findings = scanInline(`
      import { defineStore } from 'pinia'
      export const useUserStore = defineStore('user', () => {
        const userInfo = ref({})
        return { userInfo }
      }, { persist: { pick: ['userInfo.password', 'theme'] } })
    `)
    expect(findings).toHaveLength(1)
    expect(findings[0].sensitiveFields).toEqual(['userInfo.password'])
  })

  it('pick 未列入的敏感 state 不会落盘，不构成违规', () => {
    const findings = scanInline(`
      import { defineStore } from 'pinia'
      import { ref } from 'vue'
      export const useSessionStore = defineStore('session', () => {
        const accessToken = ref('')
        const userId = ref('')
        return { accessToken, userId }
      }, { persist: { pick: ['userId'] } })
    `)
    expect(findings).toHaveLength(1)
    expect(findings[0].fields).toEqual(['userId'])
    expect(findings[0].sensitiveFields).toEqual([])
  })

  it('注释、字符串与 serializer 里出现的 password 字样不算持久化字段', () => {
    const findings = scanInline(`
      import { defineStore } from 'pinia'
      export const usePrefsStore = defineStore('prefs', {
        state: () => ({ theme: 'light' }),
        persist: {
          // password 只在 serializer 里被剔除，不进入持久化字段
          serializer: {
            serialize: (state) => JSON.stringify({ ...state, note: 'password removed' })
          }
        }
      })
    `)
    expect(findings).toHaveLength(1)
    expect(findings[0].fields).toEqual(['theme'])
    expect(findings[0].sensitiveFields).toEqual([])
  })

  it('persist: false 的 store 不纳入扫描', () => {
    const findings = scanInline(`
      import { defineStore } from 'pinia'
      import { ref } from 'vue'
      export const usePlainStore = defineStore('plain', () => {
        const accessToken = ref('')
        return { accessToken }
      }, { persist: false })
    `)
    expect(findings).toEqual([])
  })

  it('computed 与 action 即使命名为 password 也不算持久化 state', () => {
    const findings = scanInline(`
      import { defineStore } from 'pinia'
      import { computed, ref } from 'vue'
      export const useAuthStore = defineStore('auth', () => {
        const theme = ref('light')
        const password = computed(() => '')
        const setPassword = () => {}
        return { theme, password, setPassword }
      }, { persist: true })
    `)
    expect(findings).toHaveLength(1)
    expect(findings[0].fields).toEqual(['theme'])
    expect(findings[0].sensitiveFields).toEqual([])
  })
})
