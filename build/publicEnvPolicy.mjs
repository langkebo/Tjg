/**
 * Shared policy for public build-time env variables.
 *
 * `VITE_*` values are embedded into the frontend bundle, so backend secret
 * material must never be exposed through them. Shared by `validateEnv` and
 * the build-output secret scanner.
 */

export const FORBIDDEN_PUBLIC_ENV_KEY =
  /^VITE_.*(SECRET|PASSWORD|PASSWD|PRIVATE_KEY|PEPPER|CREDENTIAL|SMTP|HMAC|ADMIN_KEY)/i

/**
 * @param {Record<string, string | undefined>} bag
 * @returns {{ key: string, message: string }[]}
 */
export function validatePublicEnvKeys(bag) {
  const issues = []
  for (const key of Object.keys(bag)) {
    if (FORBIDDEN_PUBLIC_ENV_KEY.test(key)) {
      issues.push({
        key,
        message: 'VITE_* values are embedded in the frontend bundle; backend secrets must never use VITE_* keys'
      })
    }
  }
  return issues
}
