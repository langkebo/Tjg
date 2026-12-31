/**
 * Build-time .env schema validator (canonical JS implementation).
 *
 * Keep this file dependency-free so both `pnpm verify:env` (plain node) and
 * the Vite plugin (via the .ts re-export) can share the same rules. Spec:
 * plan §16.3.2.
 *
 * @typedef {'dev-local'|'dev-shared'|'qa'|'staging'|'preprod'|'prod'} HulaEnv
 * @typedef {'legacy'|'hybrid'|'next'} SdkMode
 * @typedef {{severity:'error'|'warn', key:string, message:string}} EnvValidationIssue
 * @typedef {{issues:EnvValidationIssue[], ok:boolean, resolvedEnv:HulaEnv}} EnvValidationResult
 */

import { validatePublicEnvKeys } from './publicEnvPolicy.mjs'

const ALL_ENVS = ['dev-local', 'dev-shared', 'qa', 'staging', 'preprod', 'prod']
const SDK_MODES = ['legacy', 'hybrid', 'next']
const CAPABILITY_TTL_MIN_MS = 1000
const CAPABILITY_TTL_MAX_MS = 24 * 60 * 60 * 1000

function isStrictHttps(url) {
  return /^https:\/\//i.test(url)
}

function isLocalHttp(url) {
  return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url)
}

/**
 * @param {Record<string, string|undefined>} bag
 * @param {{productionBuild?: boolean}} [options]
 * @returns {EnvValidationResult}
 */
export function validateEnv(bag, options = {}) {
  const issues = []
  const push = (severity, key, message) => issues.push({ severity, key, message })

  // VITE_* values are embedded in the frontend bundle; backend secret material
  // must never be exposed through public build-time variables.
  for (const issue of validatePublicEnvKeys(bag)) {
    push('error', issue.key, issue.message)
  }

  // Fail-closed: a production build without an explicit VITE_HULA_ENV must be
  // validated against the prod tier, otherwise a missing declaration would
  // silently fall back to dev-local and bypass prod enforcement (proof/SDK/commit).
  const declaredEnv = bag.VITE_HULA_ENV
  const resolvedEnv =
    typeof declaredEnv === 'string' && declaredEnv.trim() !== ''
      ? declaredEnv
      : options.productionBuild === true
        ? 'prod'
        : 'dev-local'
  if (!ALL_ENVS.includes(resolvedEnv)) {
    push('error', 'VITE_HULA_ENV', `must be one of ${ALL_ENVS.join(', ')}`)
  }

  const uiMockRaw = bag.VITE_UI_MOCK
  const uiMock = uiMockRaw === '1'
  if (uiMockRaw !== undefined && uiMockRaw !== '' && uiMockRaw !== '0' && uiMockRaw !== '1') {
    push('error', 'VITE_UI_MOCK', `must be '0' or '1' (got '${uiMockRaw}')`)
  }
  if (uiMock && options.productionBuild === true) {
    push(
      'error',
      'VITE_UI_MOCK',
      'pure UI mock mode is dev-only and cannot be enabled for production builds'
    )
  }
  if (uiMock && resolvedEnv !== 'dev-local') {
    push('error', 'VITE_UI_MOCK', `pure UI mock mode is only allowed with VITE_HULA_ENV=dev-local (got '${resolvedEnv}')`)
  }
  if (uiMock && typeof bag.VITE_PROXY_TARGET === 'string' && bag.VITE_PROXY_TARGET.trim() !== '') {
    push('error', 'VITE_PROXY_TARGET', 'must be unset when VITE_UI_MOCK=1')
  }

  const homeserver = bag.VITE_HOMESERVER_URL
  if (!homeserver) {
    push('error', 'VITE_HOMESERVER_URL', 'required')
  } else if (uiMock && !isLocalHttp(homeserver)) {
    push(
      'error',
      'VITE_HOMESERVER_URL',
      `must use a local http:// sentinel when VITE_UI_MOCK=1 (got: ${homeserver})`
    )
  } else if (!isStrictHttps(homeserver) && !isLocalHttp(homeserver)) {
    push('error', 'VITE_HOMESERVER_URL', `must be https:// or http://localhost (got: ${homeserver})`)
  } else if (!isStrictHttps(homeserver) && isLocalHttp(homeserver) && resolvedEnv !== 'dev-local') {
    push('error', 'VITE_HOMESERVER_URL', `http:// is only allowed when VITE_HULA_ENV=dev-local`)
  }

  if (!bag.VITE_APP_NAME) push('error', 'VITE_APP_NAME', 'required')

  const sdkMode = bag.VITE_MATRIX_SDK_MODE ?? 'next'
  if (!SDK_MODES.includes(sdkMode)) {
    push('error', 'VITE_MATRIX_SDK_MODE', `must be one of ${SDK_MODES.join(', ')}`)
  }
  if (resolvedEnv === 'prod' && sdkMode !== 'next') {
    push('error', 'VITE_MATRIX_SDK_MODE', `prod releases must run in 'next' mode (got '${sdkMode}')`)
  }

  const strictEnvs = ['qa', 'staging', 'preprod', 'prod']
  if (strictEnvs.includes(resolvedEnv)) {
    if (!bag.VITE_MATRIX_SDK_COMMIT) {
      push('error', 'VITE_MATRIX_SDK_COMMIT', `required when VITE_HULA_ENV=${resolvedEnv}`)
    }
    if (!bag.VITE_TELEMETRY_DSN) {
      push(
        resolvedEnv === 'prod' ? 'error' : 'warn',
        'VITE_TELEMETRY_DSN',
        `telemetry DSN recommended for ${resolvedEnv}, required for prod`,
      )
    }
  }

  if (bag.VITE_TELEMETRY_SAMPLE_RATE !== undefined && bag.VITE_TELEMETRY_SAMPLE_RATE !== '') {
    const n = Number(bag.VITE_TELEMETRY_SAMPLE_RATE)
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      push(
        'error',
        'VITE_TELEMETRY_SAMPLE_RATE',
        `must be a number in [0, 1] (got '${bag.VITE_TELEMETRY_SAMPLE_RATE}')`,
      )
    }
  }

  const flagKeys = [
    'VITE_FF_VOIP',
    'VITE_FF_E2EE_BACKUP',
    'VITE_FF_ADMIN_CONSOLE',
    'VITE_FF_AI_OPENCLAW',
  ]
  for (const key of flagKeys) {
    const v = bag[key]
    if (v !== undefined && v !== '' && v !== 'on' && v !== 'off') {
      push('error', key, `must be 'on' or 'off' (got '${v}')`)
    }
  }

  const budget = bag.VITE_PERF_BUDGET_PROFILE
  if (budget !== undefined && budget !== '' && budget !== 'desktop' && budget !== 'mobile') {
    push('error', 'VITE_PERF_BUDGET_PROFILE', `must be 'desktop' or 'mobile' (got '${budget}')`)
  }

  const capabilityTtl = bag.VITE_CAPABILITY_TTL_MS
  if (capabilityTtl !== undefined && capabilityTtl !== '') {
    const n = Number(capabilityTtl)
    if (!Number.isInteger(n) || n < CAPABILITY_TTL_MIN_MS || n > CAPABILITY_TTL_MAX_MS) {
      push(
        'error',
        'VITE_CAPABILITY_TTL_MS',
        `must be an integer in [${CAPABILITY_TTL_MIN_MS}, ${CAPABILITY_TTL_MAX_MS}] (got '${capabilityTtl}')`,
      )
    }
  }

  const proofMode = bag.VITE_CLIENT_PROOF_MODE
  if (proofMode !== undefined && proofMode !== '' && proofMode !== 'off' && proofMode !== 'audit' && proofMode !== 'enforce') {
    push('error', 'VITE_CLIENT_PROOF_MODE', `must be 'off', 'audit' or 'enforce' (got '${proofMode}')`)
  } else if (!uiMock && proofMode !== 'enforce') {
    push(
      'error',
      'VITE_CLIENT_PROOF_MODE',
      `all backend-connected builds must run in 'enforce' mode (got '${proofMode || 'unset'}'); use VITE_UI_MOCK=1 only for disconnected UI mock`,
    )
  }

  return {
    issues,
    ok: issues.every((i) => i.severity !== 'error'),
    resolvedEnv,
  }
}

/**
 * @param {EnvValidationResult} result
 * @returns {string}
 */
export function formatIssues(result) {
  if (result.issues.length === 0) {
    return `validateEnv: all checks passed for VITE_HULA_ENV=${result.resolvedEnv}`
  }
  const lines = result.issues.map((i) => `  [${i.severity}] ${i.key}: ${i.message}`).join('\n')
  return `validateEnv: ${result.issues.length} issue(s) for VITE_HULA_ENV=${result.resolvedEnv}\n${lines}`
}
