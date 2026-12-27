/**
 * Type-safe re-export over build/validateEnv.mjs so Vite plugins and tsc
 * consumers get proper types. The canonical logic lives in the .mjs file
 * so plain Node scripts can import it without a TS loader. Spec: plan §16.3.2.
 */

// @ts-expect-error — .mjs sibling, no declaration file
import * as impl from './validateEnv.mjs'

export type HulaEnv = 'dev-local' | 'dev-shared' | 'qa' | 'staging' | 'preprod' | 'prod'
export type SdkMode = 'legacy' | 'hybrid' | 'next'

export interface EnvValidationIssue {
  severity: 'error' | 'warn'
  key: string
  message: string
}

export interface EnvValidationResult {
  issues: EnvValidationIssue[]
  ok: boolean
  resolvedEnv: HulaEnv
}

export interface EnvValidationOptions {
  /** 生产构建（`NODE_ENV=production`）时，缺失 `VITE_HULA_ENV` 按 `prod` 档校验 */
  productionBuild?: boolean
}

export const validateEnv: (
  bag: Record<string, string | undefined>,
  options?: EnvValidationOptions
) => EnvValidationResult = impl.validateEnv

export const formatIssues: (result: EnvValidationResult) => string = impl.formatIssues
