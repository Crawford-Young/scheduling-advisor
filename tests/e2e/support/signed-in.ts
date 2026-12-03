import { test as base } from '@playwright/test'
import { createSession, deleteSession } from './database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from './e2e-config'

export { expect } from '@playwright/test'

interface SignedInFixtures {
  /** The seeded user's session token, already set as the context's cookie. */
  readonly sessionToken: string
}

/**
 * `test` for specs under tests/e2e/signed-in/: each test gets its own
 * database session for the seeded user and the matching Auth.js cookie, and
 * the browser runs in the pinned zone. Skips with a pointer to the docs when
 * E2E_PG_URL is unset.
 */
export const test = base.extend<SignedInFixtures>({
  timezoneId: E2E_TIMEZONE,
  sessionToken: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const token = await createSession()
      await context.addCookies([
        {
          name: SESSION_COOKIE,
          value: token,
          url: baseURL,
          httpOnly: true,
          sameSite: 'Lax',
        },
      ])
      await use(token)
      await deleteSession(token)
    },
    { auto: true },
  ],
})
