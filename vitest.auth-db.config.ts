import { defineConfig } from 'vitest/config'
import integration from './vitest.integration.config'

// The sign-in engine against the Neon project AUTH_TEST_DATABASE_URL names:
// scripts/db/auth-db-check.mjs. One file of the integration suite, without its
// local Postgres, its Neon shim or its redirected fetch.
const { env } = integration.test ?? {}

export default defineConfig({
  ...integration,
  test: {
    ...integration.test,
    include: ['tests/integration/auth-db-check.pg.test.ts'],
    globalSetup: [],
    setupFiles: [],
    env: { ...env, DATABASE_URL: process.env.AUTH_TEST_DATABASE_URL },
  },
})
