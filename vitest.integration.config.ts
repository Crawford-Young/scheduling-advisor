import path from 'path'
import { defineConfig } from 'vitest/config'
import {
  E2E_DATABASE_URL,
  NEON_E2E_ENDPOINT,
  NEON_SHIM_SQL_URL,
} from './tests/e2e/support/e2e-config'

const TEST_TIMEOUT_MS = 20_000
/** The first hook wipes the database and applies every migration. */
const HOOK_TIMEOUT_MS = 60_000

// The Postgres integration suite (`just integration`, docs/agents/testing-and-qa.md):
// the MCP write tools against a real Postgres, through the e2e suite's own
// Neon shim. Kept out of `just test` and its coverage thresholds: it needs
// E2E_PG_URL. Placeholder env only; nothing here names a real service.
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['tests/integration/**/*.pg.test.ts'],
    globalSetup: ['./tests/integration/global-setup.ts'],
    // The same preload the e2e dev server gets: the Neon driver's one fetch URL goes to the shim.
    setupFiles: ['./tests/e2e/support/neon-fetch-redirect.mjs'],
    // One database, wiped at the start: never two files at once.
    fileParallelism: false,
    testTimeout: TEST_TIMEOUT_MS,
    hookTimeout: HOOK_TIMEOUT_MS,
    env: {
      DATABASE_URL: E2E_DATABASE_URL,
      E2E_NEON_ENDPOINT: NEON_E2E_ENDPOINT,
      E2E_NEON_SHIM_URL: NEON_SHIM_SQL_URL,
      TZ: 'UTC',
      AUTH_SECRET: 'integration-test-secret-at-least-32-chars',
      AUTH_GOOGLE_ID: 'integration-google-id',
      AUTH_GOOGLE_SECRET: 'integration-google-secret',
      UPSTASH_REDIS_REST_URL: 'https://integration.upstash.invalid',
      UPSTASH_REDIS_REST_TOKEN: 'integration-redis-token',
      VAPID_PRIVATE_KEY: 'integration-vapid-private',
      VAPID_EMAIL: 'integration@example.com',
      ANTHROPIC_API_KEY: 'sk-ant-integration-test-key',
      TOKEN_ENC_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      ENCRYPTION_KEY: 'a'.repeat(64),
      NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'integration-vapid-public',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      STRIPE_SECRET_KEY: 'sk_test_integration',
      STRIPE_WEBHOOK_SECRET: 'whsec_integration',
      STRIPE_PRICE_ID_STARTER: 'price_integration_starter',
      STRIPE_PRICE_ID_GROWTH: 'price_integration_growth',
      STRIPE_PRICE_ID_PRO: 'price_integration_pro',
      STRIPE_PACK_PRICE_ID_SMALL: 'price_integration_pack_small',
      STRIPE_PACK_PRICE_ID_MEDIUM: 'price_integration_pack_medium',
      STRIPE_PACK_PRICE_ID_LARGE: 'price_integration_pack_large',
    },
  },
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
})
