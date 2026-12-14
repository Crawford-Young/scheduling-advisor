/**
 * The APP_SECRETS bundle (#833): production keeps its secrets in ONE Secret
 * Manager secret, a JSON object of `{ "<NAME>": "<value>" }`, so the active
 * secret versions stay inside the free tier. It also carries the
 * environment-specific server values that stay out of the public repo.
 * `unpackSecretBundle` copies it into the environment at boot (`src/env.ts` at
 * import, `src/instrumentation.ts` before the first request), because several
 * modules read `process.env` directly per request.
 *
 * A plain server module: never `'use server'`, never imported by client code.
 * Errors name only key names or the problem, never a value, the raw JSON or
 * JSON.parse's own message (which can quote its input), and nothing is logged.
 * Local development sets the variables one by one and leaves APP_SECRETS unset.
 */

/** Every key APP_SECRETS may hold; any other key is refused. */
export const SECRET_BUNDLE_KEYS = [
  // Required in production.
  'DATABASE_URL',
  'AUTH_SECRET',
  'AUTH_GOOGLE_SECRET',
  'TOKEN_ENC_KEY',
  'UPSTASH_REDIS_REST_TOKEN',
  'VAPID_PRIVATE_KEY',
  'ANTHROPIC_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'CRON_SECRET',
  // Required in production; not secret, but environment-specific values kept
  // out of the public repo (apphosting.yaml).
  'AUTH_GOOGLE_ID',
  'UPSTASH_REDIS_REST_URL',
  'VAPID_EMAIL',
  'STRIPE_PRICE_ID_STARTER',
  'STRIPE_PRICE_ID_GROWTH',
  'STRIPE_PRICE_ID_PRO',
  'STRIPE_PACK_PRICE_ID_SMALL',
  'STRIPE_PACK_PRICE_ID_MEDIUM',
  'STRIPE_PACK_PRICE_ID_LARGE',
  // Optional.
  'COMPED_EMAILS',
  'FEEDBACK_GITHUB_APP_PRIVATE_KEY',
  'FEEDBACK_ADMIN_EMAILS',
] as const

const BUNDLE_VARIABLE = 'APP_SECRETS'
const ALLOWED: ReadonlySet<string> = new Set(SECRET_BUNDLE_KEYS)
// An unknown key is echoed only when it looks like a variable name, so a value
// pasted into a key's place never reaches a log.
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/

function parseBundle(raw: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${BUNDLE_VARIABLE} is not valid JSON`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${BUNDLE_VARIABLE} must be a JSON object`)
  }
  return parsed as Record<string, unknown>
}

/**
 * Moves the APP_SECRETS bundle into `target`. Absent, empty or whitespace is a
 * no-op. Every entry is checked before any is copied; then the blob is deleted,
 * so a second call is a no-op.
 */
export function unpackSecretBundle(target: NodeJS.ProcessEnv = process.env): void {
  const raw = target[BUNDLE_VARIABLE]
  if (raw === undefined || raw.trim() === '') return

  const entries = Object.entries(parseBundle(raw))
  for (const [key, value] of entries) {
    if (!ALLOWED.has(key)) {
      throw new Error(
        ENV_NAME.test(key)
          ? `${BUNDLE_VARIABLE} has a key outside SECRET_BUNDLE_KEYS: ${key}`
          : `${BUNDLE_VARIABLE} has a key outside SECRET_BUNDLE_KEYS that is not an environment variable name`,
      )
    }
    if (typeof value !== 'string' || value === '') {
      throw new Error(`${BUNDLE_VARIABLE}.${key} must be a non-empty string`)
    }
    const existing = target[key]
    if (existing !== undefined && existing !== '') {
      throw new Error(`${key} is set both in ${BUNDLE_VARIABLE} and on its own`)
    }
  }

  for (const [key, value] of entries) target[key] = value as string
  delete target[BUNDLE_VARIABLE]
}
