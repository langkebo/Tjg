const ALLOWED_REPORT_LABEL_KEYS = new Set([
  'app',
  'version',
  'rating',
  'page',
  'route',
  'threshold_ms',
  'manager',
  'kind',
  'source',
  'platform',
  'tab',
  'theme',
  'window'
])

const SENSITIVE_REPORT_KEY_PATTERN =
  /authorization|token|password|secret|proof|signature|cookie|credential|otp|mfa|captcha|nonce/i

function stripUrlQueryAndHash(value: string): string {
  const hashIndex = value.indexOf('#')
  const withoutHash = hashIndex >= 0 ? value.slice(0, hashIndex) : value
  const queryIndex = withoutHash.indexOf('?')
  return queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash
}

function stripAuthorization(value: string): string {
  return value.replace(/\b[A-Za-z-]*authorization\b\s*[:=]\s*(?:Bearer\s+)?[^\s"',}]+/gi, '[REDACTED]')
}

export function sanitizeReportPayload(payload: Record<string, unknown>): Record<string, string>
export function sanitizeReportPayload(payload: string): string
export function sanitizeReportPayload(payload: string | Record<string, unknown>): string | Record<string, string> {
  if (typeof payload === 'string') {
    return stripAuthorization(payload).replace(/([^\s"'={},]*?)[?#][^\s"',}\n]*/g, '$1')
  }

  const sanitized: Record<string, string> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (!ALLOWED_REPORT_LABEL_KEYS.has(key) || SENSITIVE_REPORT_KEY_PATTERN.test(key)) continue
    if (value === undefined || value === null) continue
    sanitized[key] = stripUrlQueryAndHash(stripAuthorization(String(value)))
  }
  return sanitized
}

export function formatReportLabels(labels: Record<string, string>): string {
  const safeLabels = sanitizeReportPayload(labels)
  const entries = Object.entries(safeLabels)
    .map(([key, value]) => `${key}="${value}"`)
    .join(',')
  return entries ? `{${entries}}` : ''
}
