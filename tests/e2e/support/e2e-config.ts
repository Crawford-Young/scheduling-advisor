import { createECDH } from 'node:crypto'

/**
 * Settings shared by playwright.config.ts, the signed-in setup and the
 * signed-in fixture. Nothing here reaches the app bundle.
 *
 * The signed-in project needs a real, disposable Postgres 16 database named
 * by `E2E_PG_URL`: it is wiped and re-migrated on every run, so the URL is
 * refused unless its host is local (CI's `postgres` service only when CI=true),
 * its port is 5432 (or E2E_PG_ALLOW_PORT; a URL with no port uses PGPORT) and
 * the database name contains "e2e" and uses only letters, digits, _ and -
 * (support/disposable-database.mjs). With the
 * variable unset, the signed-in specs skip and the unauthenticated suite runs
 * against the placeholder env as before.
 */

export const E2E_PG_URL = process.env.E2E_PG_URL

// Never against E2E_BASE_URL: the signed-in project seeds and signs in to the
// local dev server it starts, not a deployment.
export const SIGNED_IN_ENABLED = Boolean(E2E_PG_URL) && !process.env.E2E_BASE_URL

export const SIGNED_IN_SKIP_REASON =
  'Signed-in e2e skipped: set E2E_PG_URL to a local Postgres 16 database whose name contains ' +
  '"e2e" (letters, digits, _ and - only; port 5432 or E2E_PG_ALLOW_PORT; it is wiped on every ' +
  'run) and leave E2E_BASE_URL unset. See "Signed-in e2e" in AGENTS.md.'

// The only defaults: playwright.config.ts passes the resolved ports to the
// helper servers, which have none of their own.
const DEFAULT_NEON_SHIM_PORT = 4600
const DEFAULT_FAKE_UPSTASH_PORT = 4601
const DEFAULT_FAKE_GOOGLE_PORT = 4602
const DEFAULT_FAKE_MICROSOFT_PORT = 4604
const DEFAULT_FAKE_STRIPE_PORT = 4603
const DEFAULT_FAKE_PUSH_PORT = 4604

export const NEON_SHIM_PORT = Number(process.env.E2E_NEON_SHIM_PORT ?? DEFAULT_NEON_SHIM_PORT)
export const FAKE_UPSTASH_PORT = Number(
  process.env.E2E_FAKE_UPSTASH_PORT ?? DEFAULT_FAKE_UPSTASH_PORT,
)

export const FAKE_GOOGLE_PORT = Number(process.env.E2E_FAKE_GOOGLE_PORT ?? DEFAULT_FAKE_GOOGLE_PORT)

/**
 * The fake Google Calendar API (support/fake-google.mjs) as the app's
 * `E2E_GOOGLE_API_ROOT`: loopback http with a trailing slash, the only shape
 * the app takes.
 */
export const FAKE_GOOGLE_API_ROOT = `http://127.0.0.1:${FAKE_GOOGLE_PORT}/`

export const FAKE_MICROSOFT_PORT = Number(
  process.env.E2E_FAKE_MICROSOFT_PORT ?? DEFAULT_FAKE_MICROSOFT_PORT,
)

/**
 * The fake Microsoft (support/fake-microsoft.mjs) as the app's
 * `E2E_MICROSOFT_API_ROOT`, the same shape as Google's. Setting it is what
 * turns Outlook on in the signed-in dev server.
 */
export const FAKE_MICROSOFT_API_ROOT = `http://127.0.0.1:${FAKE_MICROSOFT_PORT}/`

export const FAKE_STRIPE_PORT = Number(process.env.E2E_FAKE_STRIPE_PORT ?? DEFAULT_FAKE_STRIPE_PORT)

/** The fake Stripe API (support/fake-stripe.mjs), which stripe-redirect.mjs sends the app to. */
export const FAKE_STRIPE_ROOT = `http://127.0.0.1:${FAKE_STRIPE_PORT}/`

/** Where push-redirect.mjs sends the app's pushes; a spec listens there (push-device.ts). */
export const FAKE_PUSH_PORT = Number(process.env.E2E_FAKE_PUSH_PORT ?? DEFAULT_FAKE_PUSH_PORT)

/** The bearer the reminder sender's route takes in signed-in mode. */
export const E2E_CRON_SECRET = 'e2e-cron-secret'

const VAPID_KEY_BYTES = 32

/**
 * What the reminder sender needs in signed-in mode. web-push refuses the
 * placeholder keys as it loads, so these are a real pair, worked out from a
 * fixed number: they sign for nobody.
 */
export function pushServerEnv(): Readonly<Record<string, string>> {
  const keys = createECDH('prime256v1')
  keys.setPrivateKey(Buffer.alloc(VAPID_KEY_BYTES, 1))
  return {
    CRON_SECRET: E2E_CRON_SECRET,
    E2E_FAKE_PUSH_PORT: String(FAKE_PUSH_PORT),
    VAPID_PRIVATE_KEY: keys.getPrivateKey('base64url'),
    NEXT_PUBLIC_VAPID_PUBLIC_KEY: keys.getPublicKey('base64url'),
  }
}

/** Where the local Neon `/sql` shim listens (plain HTTP, loopback only). */
export const NEON_SHIM_SQL_URL = `http://127.0.0.1:${NEON_SHIM_PORT}/sql`
export const FAKE_UPSTASH_URL = `http://127.0.0.1:${FAKE_UPSTASH_PORT}`

/**
 * The app's DATABASE_URL in signed-in mode. The Neon HTTP driver turns host
 * `db.neon-e2e.invalid` into `https://api.neon-e2e.invalid/sql`; the
 * `--import`ed fetch preload (support/neon-fetch-redirect.mjs) rewrites
 * exactly that URL to the shim. `.invalid` is a reserved TLD that never
 * resolves, so without the preload every query fails fast instead of
 * reaching anything real.
 */
export const E2E_DATABASE_URL = 'postgresql://e2e:e2e@db.neon-e2e.invalid/e2e'
export const NEON_E2E_ENDPOINT = 'https://api.neon-e2e.invalid/sql'

/**
 * The dev server's TOKEN_ENC_KEY: the env's, else base64 of 32 zero bytes (a
 * valid key shape). The import spec encrypts its seeded Google tokens with it.
 */
export const DEV_TOKEN_ENC_KEY =
  process.env.TOKEN_ENC_KEY ?? 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

/** The browser and the dev server both run in this zone (CI is UTC). */
export const E2E_TIMEZONE = 'UTC'

/** Auth.js cookie name over plain http (no `__Secure-` prefix). */
export const SESSION_COOKIE = 'authjs.session-token'

export interface SeededUser {
  readonly id: string
  readonly email: string
  readonly name: string
  readonly username: string
}

export const SEEDED_USER: SeededUser = {
  id: 'e2e-user-0001',
  email: 'e2e-user@example.test',
  name: 'E2E Person',
  username: 'e2e_person',
}

/** Title of the seeded event that starts at noon UTC on the day setup ran. */
export const SEEDED_TODAY_EVENT_TITLE = 'E2E seeded standup'

/**
 * The seeded session event (tomorrow 16:00 UTC, with its own exercise plan):
 * a fixed id, so the setup can warm `/sessions/<id>` before any spec runs.
 */
export const SEEDED_SESSION_EVENT_ID = '00000000-0000-4000-8000-00000000e001'
export const SEEDED_SESSION_EVENT_TITLE = 'E2E seeded strength session'

/**
 * The one admin of the feedback widget (cybond-specs#16) in signed-in mode:
 * `FEEDBACK_ADMIN_EMAILS` names only this user, so SEEDED_USER and every other
 * spec's shell carries no Report button.
 */
export const FEEDBACK_ADMIN_USER: SeededUser = {
  id: 'e2e-feedback-admin',
  email: 'e2e-feedback-admin@example.test',
  name: 'E2E Admin',
  username: 'e2e_admin',
}

/**
 * The admin's avatar, stored as Auth.js stores a Google `picture` (#673): a
 * cross-origin https image, which the CSP's img-src shows and its connect-src
 * refuses to fetch. The host never resolves, so the shell shows the fallback
 * initial unless a spec routes the URL.
 */
export const FEEDBACK_ADMIN_IMAGE = 'https://avatar.example.test/a/e2e-admin=s96-c'

/**
 * Placeholder GitHub App env, so the widget renders. The key is not a PEM, so
 * a submit fails with a config error before any request leaves the server.
 */
export const FEEDBACK_SERVER_ENV: Readonly<Record<string, string>> = {
  FEEDBACK_ADMIN_EMAILS: FEEDBACK_ADMIN_USER.email,
  FEEDBACK_GITHUB_APP_ID: 'e2e-app',
  FEEDBACK_GITHUB_APP_PRIVATE_KEY: 'e2e-placeholder-not-a-key',
  FEEDBACK_GITHUB_INSTALLATION_ID: '1',
  FEEDBACK_REPO: 'e2e/feedback',
}
