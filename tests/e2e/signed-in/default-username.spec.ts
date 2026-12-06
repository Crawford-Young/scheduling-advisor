import { test, expect } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import {
  LEGACY_USER,
  createSession,
  deleteSession,
  seedLegacyUser,
  usernameState,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#15, against the real database: a user created before generated
// usernames gets one the first time a signed-in page renders, and the rename
// clock is NOT started, so their first setUsername change stays free. Signs in
// as LEGACY_USER, not the seeded user, so it needs its own session.
const GENERATED = /^maya_\d{4}$/

test.use({ timezoneId: E2E_TIMEZONE })

test('a user with no username gets a generated one, without stamping the rename clock', async ({
  page,
  context,
  baseURL,
}) => {
  test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  await seedLegacyUser()
  expect(await usernameState(LEGACY_USER.id)).toEqual({
    username: null,
    lastUsernameChangeAt: null,
  })
  const token = await createSession(LEGACY_USER.id)
  await context.addCookies([
    { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)

  try {
    await page.goto('/calendar')
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible()

    const state = await usernameState(LEGACY_USER.id)
    expect(state.username).toMatch(GENERATED)
    expect(state.lastUsernameChangeAt).toBeNull()
    // The generated name is a live profile right away.
    await page.goto(`/u/${state.username}`)
    await expect(page.getByText(`@${state.username}`)).toBeVisible()
  } finally {
    await deleteSession(token)
  }
})
