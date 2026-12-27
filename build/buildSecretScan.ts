/**
 * Type-safe re-export over build/buildSecretScan.mjs so Vite plugins and tsc
 * consumers get proper types. The canonical logic lives in the .mjs file so
 * plain Node scripts can import it without a TS loader.
 */

// @ts-expect-error — .mjs sibling, no declaration file
import * as impl from './buildSecretScan.mjs'

export interface SecretFinding {
  rule: string
  file: string
  line: number
}

export interface BuildSecretScanResult {
  findings: SecretFinding[]
  scannedFiles: number
  missing: boolean
}

export interface PublicEnvIssue {
  key: string
  message: string
}

export const validatePublicEnvKeys: (bag: Record<string, string | undefined>) => PublicEnvIssue[] =
  impl.validatePublicEnvKeys

export const scanBuildOutput: (distDir: string) => BuildSecretScanResult = impl.scanBuildOutput

export const formatScanResult: (result: BuildSecretScanResult, distDir: string) => string = impl.formatScanResult
