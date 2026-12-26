import type { Locator, Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteSession,
  deleteUser,
  googleAccountOf,
  googleConnectionOf,
  googleSignInsOf,
  seedGoogleImportUser,
  signInHoldsCalendar,
} from '../support/database'
import {
  E2E_TIMEZONE,
  FAKE_GOOGLE_API_ROOT,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import {
  FAKE_GOOGLE_ACCOUNT_COOKIE,
  FAKE_GOOGLE_ASK_COOKIE,
  FAKE_GOOGLE_REFUSED_TOKEN,
  FAKE_GOOGLE_REVOKED_TOKEN,
} from '../support/fake-google.mjs'
import { test as base, expect } from '../support/test'

// cybond-specs#63: a Google Calendar connection apart from the sign-in, against
// the fake Google (support/fake-google.mjs). Each test signs in as its own user.
type Seed = NonNullable<Parameters<typeof seedGoogleImportUser>[0]>

/** Signed in with Google, and no calendar connected. */
const PLAIN_SIGN_IN: Seed = { scope: 'openid email profile', refreshToken: null }
/** A calendar connected, then taken away in the Google account. */
const REVOKED: Seed = { refreshToken: FAKE_GOOGLE_REVOKED_TOKEN, expired: true }
/** A calendar connected, whose grant Google cannot end when asked. */
const KEPT_AT_GOOGLE: Seed = { refreshToken: FAKE_GOOGLE_REFUSED_TOKEN }

const test = base.extend<{ readonly seed: Seed; readonly userId: string }>({
  timezoneId: E2E_TIMEZONE,
  viewport: { width: 1280, height: 900 },
  seed: [PLAIN_SIGN_IN, { option: true }],
  userId: [
    async ({ context, baseURL, seed }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const id = await seedGoogleImportUser(seed)
      const token = await createSession(id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(id)
      await deleteSession(token)
      await deleteUser(id)
    },
    { auto: true },
  ],
})

const THEMES = ['light', 'dark'] as const
const SETTLE_TIMEOUT_MS = 15_000
const TEST_TIMEOUT_MS = 120_000
const LEFT_AT_GOOGLE =
  "Cybond no longer has your calendar. To remove it at Google too, open your Google Account's third-party access."
const NO_ACCESS = /^Cybond no longer has access to Google Calendar\./

const integrations = (page: Page): Locator => page.getByRole('region', { name: 'Integrations' })

async function openSettings(page: Page): Promise<void> {
  await page.goto('/settings#integrations')
  await expect(integrations(page)).toBeVisible()
  await page.waitForLoadState('networkidle')
}

/** Which Google account the browser is signed in to when the consent page opens. */
async function signInToGoogleAs(page: Page, account: string): Promise<void> {
  await page
    .context()
    .addCookies([{ name: FAKE_GOOGLE_ACCOUNT_COOKIE, value: account, url: FAKE_GOOGLE_API_ROOT }])
}

test('connects a calendar of another Google account, and disconnecting keeps the person signed in', async ({
  page,
  userId,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS)
  const calendarAccount = `calendar-${userId}`
  await signInToGoogleAs(page, calendarAccount)
  await openSettings(page)
  await integrations(page).getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(integrations(page).getByText(/^Connected\./)).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  expect(new URL(page.url()).pathname).toBe('/settings')
  expect(await googleConnectionOf(userId)).toEqual({
    providerAccountId: calendarAccount,
    status: 'active',
  })
  // It is a calendar only: that account is no way to sign in.
  expect(await googleSignInsOf(userId)).toEqual([googleAccountOf(userId)])

  // A refused connect's words go with the calendar they were about.
  await page.goto('/settings?connect=other-account#integrations')
  await expect(integrations(page).getByRole('alert')).toBeVisible()
  await page.waitForLoadState('networkidle')
  await integrations(page).getByRole('button', { name: 'Disconnect' }).click()
  await expect(integrations(page).getByText(/^Not connected\./)).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  await expect(integrations(page).getByRole('alert')).toHaveCount(0)
  expect(await googleConnectionOf(userId)).toBeNull()
  await openSettings(page)
})

test('a press on Connect before the page is running waits for it, then connects', async ({
  page,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS)
  let release = (): void => {}
  const held = new Promise<void>((done) => (release = done))
  await page.route('**/_next/**/*.js*', async (route) => {
    await held
    await route.continue()
  })
  await page.goto('/settings#integrations', { waitUntil: 'commit' })
  const connect = integrations(page).getByRole('button', { name: 'Connect', exact: true })
  await expect(connect).toBeVisible()
  await expect(connect).toBeDisabled()

  const pressed = connect.click()
  release()
  await pressed
  await expect(integrations(page).getByText(/^Connected\./)).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
})

test.describe('a calendar whose access was taken away', () => {
  test.use({ seed: REVOKED })

  for (const theme of THEMES) {
    test(`asks for a reconnect until it is done, with no axe violations in the ${theme} theme`, async ({
      page,
      userId,
    }) => {
      test.setTimeout(TEST_TIMEOUT_MS)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await openSettings(page)
      await page.getByRole('button', { name: 'Load calendars' }).click()
      await expect
        .poll(() => signInHoldsCalendar(userId), { timeout: SETTLE_TIMEOUT_MS })
        .toBe(false)

      await page.goto('/calendar')
      await expect(page.getByText(NO_ACCESS)).toBeVisible()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
      await page.getByText(NO_ACCESS).getByRole('link', { name: 'Settings' }).click()
      await expect(integrations(page).getByText(NO_ACCESS)).toBeVisible()
      await page.waitForLoadState('networkidle')

      // An account they do not sign in with is refused: the one it was connected to holds the place.
      await signInToGoogleAs(page, `other-${userId}`)
      await integrations(page).getByRole('button', { name: 'Reconnect' }).click()
      await expect(integrations(page).getByRole('alert')).toHaveText(
        /^Your calendar connection to another Google account needs reconnecting\./,
        { timeout: SETTLE_TIMEOUT_MS },
      )
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })

      await page.waitForLoadState('networkidle')
      await signInToGoogleAs(page, googleAccountOf(userId))
      await integrations(page).getByRole('button', { name: 'Reconnect' }).click()
      await expect(integrations(page).getByText(/^Connected\./)).toBeVisible({
        timeout: SETTLE_TIMEOUT_MS,
      })
      await expect(integrations(page).getByRole('alert')).toHaveCount(0)
      expect((await googleConnectionOf(userId))?.status).toBe('active')
      await page.goto('/calendar')
      await expect(page.getByText(NO_ACCESS)).toHaveCount(0)
    })
  }
})

test('of two connects open in two tabs, the newest is the one that connects', async ({
  context,
  page,
  userId,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS)
  await context.addCookies([
    { name: FAKE_GOOGLE_ASK_COOKIE, value: 'yes', url: FAKE_GOOGLE_API_ROOT },
  ])
  const newer = await context.newPage()
  for (const tab of [page, newer]) {
    await openSettings(tab)
    await integrations(tab).getByRole('button', { name: 'Connect', exact: true }).click()
    await expect(tab.getByRole('link', { name: 'Allow' })).toBeVisible({
      timeout: SETTLE_TIMEOUT_MS,
    })
  }

  await page.getByRole('link', { name: 'Allow' }).click()
  await expect(integrations(page).getByRole('alert')).toHaveText(/no longer valid/, {
    timeout: SETTLE_TIMEOUT_MS,
  })
  expect(await googleConnectionOf(userId)).toBeNull()

  await newer.getByRole('link', { name: 'Allow' }).click()
  await expect(integrations(newer).getByText(/^Connected\./)).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  expect((await googleConnectionOf(userId))?.status).toBe('active')
})

test.describe('a disconnect that Google does not confirm', () => {
  test.use({ seed: KEPT_AT_GOOGLE })

  for (const theme of THEMES) {
    test(`still disconnects, and says what is left at Google, in the ${theme} theme`, async ({
      page,
      userId,
    }) => {
      test.setTimeout(TEST_TIMEOUT_MS)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await openSettings(page)
      await expect(integrations(page).getByText(/^Connected\./)).toBeVisible()
      await integrations(page).getByRole('button', { name: 'Disconnect' }).click()
      await expect(integrations(page).getByText(LEFT_AT_GOOGLE)).toBeVisible({
        timeout: SETTLE_TIMEOUT_MS,
      })
      await expect(integrations(page).getByText(/^Not connected\./)).toBeVisible()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
      expect(await signInHoldsCalendar(userId)).toBe(false)

      await openSettings(page)
      await expect(integrations(page).getByText(/^Not connected\./)).toBeVisible()
    })
  }
})
