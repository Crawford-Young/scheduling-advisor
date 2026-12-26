import { fileURLToPath } from 'node:url'
import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test'
import {
  DEV_TOKEN_ENC_KEY,
  E2E_DATABASE_URL,
  E2E_PG_URL,
  E2E_TIMEZONE,
  FAKE_GOOGLE_API_ROOT,
  FAKE_GOOGLE_PORT,
  FAKE_MICROSOFT_API_ROOT,
  FAKE_MICROSOFT_PORT,
  FAKE_STRIPE_PORT,
  FAKE_STRIPE_ROOT,
  FAKE_UPSTASH_PORT,
  FEEDBACK_SERVER_ENV,
  FAKE_UPSTASH_URL,
  NEON_E2E_ENDPOINT,
  NEON_SHIM_PORT,
  NEON_SHIM_SQL_URL,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
  pushServerEnv,
} from './tests/e2e/support/e2e-config'
import { chromiumLaunchOptions } from './tests/e2e/support/chromium-launch'
import { FAKE_MICROSOFT_CLIENT } from './tests/e2e/support/fake-microsoft.mjs'

// Port is configurable so concurrent sessions can run e2e on a fresh port without
// reusing another session's dev server. `next dev` reads PORT from the env itself.
// E2E_BASE_URL overrides both, so the compliance spec can run against the live
// deployment (W6 production sweep) instead of a local server.
const PORT = process.env.PORT ?? '3000'
const BASE_URL = process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`
// PW_CHROMIUM_EXECUTABLE (unset in CI) points the Chromium projects at a local binary.
const CHROMIUM_LAUNCH = { launchOptions: chromiumLaunchOptions(process.env) }
const WEB_SERVER_TIMEOUT_MS = 120000
const HELPER_SERVER_TIMEOUT_MS = 30000

// Signed-in mode (E2E_PG_URL set): the dev server talks to a local Neon shim
// over a seeded Postgres, a fake Upstash, a fake Google Calendar API and a fake
// Microsoft, instead of placeholders.
// See "Signed-in e2e" in AGENTS.md.
const FETCH_REDIRECT = fileURLToPath(
  new URL('./tests/e2e/support/neon-fetch-redirect.mjs', import.meta.url),
)
const PUSH_REDIRECT = fileURLToPath(
  new URL('./tests/e2e/support/push-redirect.mjs', import.meta.url),
)
// In both modes: with no fake named it refuses every Stripe host.
const STRIPE_REDIRECT = fileURLToPath(
  new URL('./tests/e2e/support/stripe-redirect.mjs', import.meta.url),
)
const STRIPE_NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --import="${STRIPE_REDIRECT}"`.trim()
const signedInServerEnv: Record<string, string> = SIGNED_IN_ENABLED
  ? {
      DATABASE_URL: E2E_DATABASE_URL,
      UPSTASH_REDIS_REST_URL: FAKE_UPSTASH_URL,
      E2E_GOOGLE_API_ROOT: FAKE_GOOGLE_API_ROOT,
      E2E_MICROSOFT_API_ROOT: FAKE_MICROSOFT_API_ROOT,
      OUTLOOK_CLIENT_ID: FAKE_MICROSOFT_CLIENT.id,
      OUTLOOK_CLIENT_SECRET: FAKE_MICROSOFT_CLIENT.secret,
      E2E_NEON_ENDPOINT: NEON_E2E_ENDPOINT,
      E2E_NEON_SHIM_URL: NEON_SHIM_SQL_URL,
      E2E_FAKE_STRIPE_ROOT: FAKE_STRIPE_ROOT,
      NODE_OPTIONS: `${STRIPE_NODE_OPTIONS} --import="${FETCH_REDIRECT}" --import="${PUSH_REDIRECT}"`,
      TZ: E2E_TIMEZONE,
      ...FEEDBACK_SERVER_ENV,
      ...pushServerEnv(),
    }
  : {}
// Say once, from the main process (workers re-load this file), why the
// signed-in project is about to skip.
if (!SIGNED_IN_ENABLED && process.env.TEST_WORKER_INDEX === undefined) {
  process.stderr.write(`${SIGNED_IN_SKIP_REASON}\n`)
}
type WebServerConfig = Exclude<NonNullable<PlaywrightTestConfig['webServer']>, unknown[]>
const helperServers: WebServerConfig[] = SIGNED_IN_ENABLED
  ? [
      {
        command: 'node tests/e2e/support/neon-shim.mjs',
        url: `http://127.0.0.1:${NEON_SHIM_PORT}/health`,
        reuseExistingServer: false,
        timeout: HELPER_SERVER_TIMEOUT_MS,
        env: { E2E_PG_URL: E2E_PG_URL ?? '', E2E_NEON_SHIM_PORT: String(NEON_SHIM_PORT) },
      },
      {
        command: 'node tests/e2e/support/fake-upstash.mjs',
        url: FAKE_UPSTASH_URL,
        reuseExistingServer: false,
        timeout: HELPER_SERVER_TIMEOUT_MS,
        env: { E2E_FAKE_UPSTASH_PORT: String(FAKE_UPSTASH_PORT) },
      },
      {
        command: 'node tests/e2e/support/fake-google.mjs',
        url: FAKE_GOOGLE_API_ROOT,
        reuseExistingServer: false,
        timeout: HELPER_SERVER_TIMEOUT_MS,
        env: { E2E_FAKE_GOOGLE_PORT: String(FAKE_GOOGLE_PORT) },
      },
      {
        command: 'node tests/e2e/support/fake-microsoft.mjs',
        url: FAKE_MICROSOFT_API_ROOT,
        reuseExistingServer: false,
        timeout: HELPER_SERVER_TIMEOUT_MS,
        env: { E2E_FAKE_MICROSOFT_PORT: String(FAKE_MICROSOFT_PORT) },
      },
      {
        command: 'node tests/e2e/support/fake-stripe.mjs',
        url: FAKE_STRIPE_ROOT,
        reuseExistingServer: false,
        timeout: HELPER_SERVER_TIMEOUT_MS,
        env: { E2E_FAKE_STRIPE_PORT: String(FAKE_STRIPE_PORT) },
      },
    ]
  : []

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: 'html',
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], ...CHROMIUM_LAUNCH },
      testIgnore: ['signed-in/**', '*.setup.ts'],
    },
    { name: 'signed-in setup', testMatch: 'signed-in.setup.ts' },
    {
      name: 'signed-in',
      use: { ...devices['Desktop Chrome'], ...CHROMIUM_LAUNCH },
      testMatch: 'signed-in/**/*.spec.ts',
      dependencies: ['signed-in setup'],
    },
  ],
  webServer: [
    ...helperServers,
    {
      // No deps check: from a .claude/worktrees checkout (node_modules a symlink to the
      // main checkout's) pnpm would reinstall and repoint the main links into the worktree (#640).
      // Needed when Playwright starts directly; under `pnpm exec` pnpm already skips it for children.
      command: 'pnpm --config.verify-deps-before-run=false dev',
      url: `${BASE_URL}/api/health`,
      reuseExistingServer: !process.env.CI,
      timeout: WEB_SERVER_TIMEOUT_MS,
      env: {
        DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://test:test@localhost:5432/test',
        AUTH_SECRET: process.env.AUTH_SECRET ?? 'playwright-test-secret-at-least-32-chars-long',
        AUTH_GOOGLE_ID: process.env.AUTH_GOOGLE_ID ?? 'playwright-google-id',
        AUTH_GOOGLE_SECRET: process.env.AUTH_GOOGLE_SECRET ?? 'playwright-google-secret',
        UPSTASH_REDIS_REST_URL:
          process.env.UPSTASH_REDIS_REST_URL ?? 'https://playwright.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN ?? 'playwright-redis-token',
        VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY ?? 'playwright-vapid-private',
        VAPID_EMAIL: process.env.VAPID_EMAIL ?? 'playwright@example.com',
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? 'sk-ant-playwright-test-key',
        // base64 of 32 zero bytes unless set — valid key shape for the unauthenticated suite
        TOKEN_ENC_KEY: DEV_TOKEN_ENC_KEY,
        ENCRYPTION_KEY:
          process.env.ENCRYPTION_KEY ??
          'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        NEXT_PUBLIC_VAPID_PUBLIC_KEY:
          process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? 'playwright-vapid-public',
        NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL ?? BASE_URL,
        // Always the placeholder: Stripe is a local fake here.
        STRIPE_SECRET_KEY: 'sk_test_playwright',
        NODE_OPTIONS: STRIPE_NODE_OPTIONS,
        STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET ?? 'whsec_playwright',
        STRIPE_PRICE_ID_STARTER: process.env.STRIPE_PRICE_ID_STARTER ?? 'price_playwright_starter',
        STRIPE_PRICE_ID_GROWTH: process.env.STRIPE_PRICE_ID_GROWTH ?? 'price_playwright_growth',
        STRIPE_PRICE_ID_PRO: process.env.STRIPE_PRICE_ID_PRO ?? 'price_playwright_pro',
        STRIPE_PACK_PRICE_ID_SMALL:
          process.env.STRIPE_PACK_PRICE_ID_SMALL ?? 'price_playwright_pack_small',
        STRIPE_PACK_PRICE_ID_MEDIUM:
          process.env.STRIPE_PACK_PRICE_ID_MEDIUM ?? 'price_playwright_pack_medium',
        STRIPE_PACK_PRICE_ID_LARGE:
          process.env.STRIPE_PACK_PRICE_ID_LARGE ?? 'price_playwright_pack_large',
        ...signedInServerEnv,
      },
    },
  ],
})
