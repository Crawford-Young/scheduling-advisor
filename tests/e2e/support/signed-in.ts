import { test as base } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { CHECK_IN_PROMPT_DISMISSED_PREFIX } from '@/lib/check-in-prompt'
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
 * the browser runs in the pinned zone. The intro splash is marked as already
 * played before any page script runs, so its overlay never covers a click (a
 * fresh context is a first visit, #128). Skips with a pointer to the docs when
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
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      // The seeded user has unanswered events today, so from their end (or
      // 18:00) the calendar's check-in card would shift every layout a spec
      // measures. Dismissed for today; the browser runs in UTC, so the ISO
      // date is the local one. A spec that needs the card signs in on its own.
      await context.addInitScript(
        ([prefix]) =>
          window.localStorage.setItem(`${prefix}${new Date().toISOString().slice(0, 10)}`, '1'),
        [CHECK_IN_PROMPT_DISMISSED_PREFIX] as const,
      )
      await use(token)
      await deleteSession(token)
    },
    { auto: true },
  ],
})
