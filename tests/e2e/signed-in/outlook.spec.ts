import type { Locator, Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteSession,
  deleteUser,
  eventsOfUser,
  expireOutlookAccess,
  fixEventOf,
  importCalendarSyncedAt,
  outlookConnectionOf,
  seedGoogleImportUser,
  seedRevokedOutlook,
} from '../support/database'
import {
  E2E_TIMEZONE,
  FAKE_MICROSOFT_API_ROOT,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import {
  FAKE_MICROSOFT_ACCOUNT,
  FAKE_MICROSOFT_ACCOUNT_COOKIE,
  FAKE_MICROSOFT_REFUSAL_COOKIE,
  FAKE_OUTLOOK_ONE_OFF,
  FAKE_OUTLOOK_PRIMARY,
  FAKE_OUTLOOK_READER,
  FAKE_OUTLOOK_SERIES,
  FAKE_OUTLOOK_TEAM,
  fakeSeriesMonday,
} from '../support/fake-microsoft.mjs'
import { integrationRow } from '../support/integrations'
import { test as base, expect } from '../support/test'

// cybond-specs#62: an Outlook calendar connected and imported against the fake
// Microsoft (support/fake-microsoft.mjs), which is what turns Outlook on here.
// Each test signs in as its own user, with no Google calendar connected.
const test = base.extend<{ readonly userId: string }>({
  timezoneId: E2E_TIMEZONE,
  viewport: { width: 1280, height: 900 },
  userId: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const id = await seedGoogleImportUser({ scope: 'openid email profile', refreshToken: null })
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
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const WEEK_MS = 7 * 24 * HOUR_MS
/** 09:00 in Kolkata, where the fake series lives. */
const STANDUP_MS = 3.5 * HOUR_MS
const NO_ACCESS = /^Cybond no longer has access to Outlook Calendar\./
const TEAM_ID = `outlook:${FAKE_OUTLOOK_TEAM.id}`

const accountId = (sub: string): string => `${FAKE_MICROSOFT_ACCOUNT.tid}.${sub}`
const integrations = (page: Page): Locator => page.getByRole('region', { name: 'Integrations' })
const outlook = (page: Page): Locator => integrationRow(integrations(page), 'Outlook Calendar')
const google = (page: Page): Locator => integrationRow(integrations(page), 'Google Calendar')
const picker = (page: Page): Locator =>
  page.getByRole('region', { name: 'Import from Outlook Calendar' })
const calendarBox = (page: Page, name: string): Locator =>
  picker(page).getByRole('checkbox', { name, exact: true })

async function openSettings(page: Page): Promise<void> {
  await page.goto('/settings#integrations')
  await expect(outlook(page)).toBeVisible()
  await page.waitForLoadState('networkidle')
}

/** What the fake Microsoft's consent page finds in the browser when it opens. */
async function atMicrosoft(page: Page, name: string, value: string): Promise<void> {
  await page.context().addCookies([{ name, value, url: FAKE_MICROSOFT_API_ROOT }])
}

async function connect(page: Page, button: 'Connect' | 'Reconnect'): Promise<void> {
  await outlook(page).getByRole('button', { name: button, exact: true }).click()
}

async function expectConnected(page: Page): Promise<void> {
  await expect(outlook(page).getByText(/^Connected\./)).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await page.waitForLoadState('networkidle')
}

async function expectAccessible(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

async function syncNow(page: Page): Promise<void> {
  await picker(page).getByRole('button', { name: 'Sync now' }).click()
  await expect(picker(page).getByRole('status')).toHaveText('2 calendars synced.', {
    timeout: SETTLE_TIMEOUT_MS,
  })
}

/** The start times of `userId`'s events with this title, earliest first. */
async function startsOf(userId: string, title: string): Promise<number[]> {
  return (await eventsOfUser(userId))
    .filter((row) => row.title === title)
    .map((row) => row.startAt!.getTime())
    .sort((a, b) => a - b)
}

test('connects, imports a picked calendar, refreshes its access and lets go of it', async ({
  page,
  userId,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS)
  await atMicrosoft(page, FAKE_MICROSOFT_ACCOUNT_COOKIE, userId)
  await openSettings(page)
  await expect(picker(page)).toHaveCount(0)
  await connect(page, 'Connect')
  await expectConnected(page)
  expect(new URL(page.url()).pathname + new URL(page.url()).hash).toBe('/settings#outlook-import')
  await expect(google(page).getByText(/^Not connected\./)).toBeVisible()
  const first = await outlookConnectionOf(userId)
  expect(first).toMatchObject({ providerAccountId: accountId(userId), status: 'active' })

  // The default calendar alone is picked at first; a read-only one can be.
  await picker(page).getByRole('button', { name: 'Load calendars' }).click()
  await expect(picker(page).getByRole('status')).toHaveText('Found 3 calendars.')
  await expect(calendarBox(page, FAKE_OUTLOOK_PRIMARY.name)).toBeChecked()
  await expect(calendarBox(page, FAKE_OUTLOOK_TEAM.name)).not.toBeChecked()
  await expect(calendarBox(page, FAKE_OUTLOOK_READER.name)).toBeEnabled()

  // A pick imports at once.
  const box = calendarBox(page, FAKE_OUTLOOK_TEAM.name)
  await box.click()
  await expect(box).toHaveAttribute('aria-checked', 'true')
  await expect(box).toBeEnabled({ timeout: SETTLE_TIMEOUT_MS })
  await expect
    .poll(() => importCalendarSyncedAt(userId, TEAM_ID), { timeout: SETTLE_TIMEOUT_MS })
    .not.toBeNull()
  const monday = fakeSeriesMonday()
  const standups = await startsOf(userId, FAKE_OUTLOOK_SERIES.subject)
  // The second week is deleted in Outlook, and the third moved an hour later.
  expect(standups.slice(0, 2)).toEqual([
    monday + STANDUP_MS,
    monday + 2 * WEEK_MS + STANDUP_MS + HOUR_MS,
  ])
  const planning = await startsOf(userId, FAKE_OUTLOOK_ONE_OFF.subject)
  expect(planning).toEqual([monday + 12 * HOUR_MS])

  // Twice on a spent access token: a refresh token works once, so the second
  // sync only runs if the first kept the new one. Nothing is doubled.
  for (let round = 0; round < 2; round += 1) {
    const { refreshToken: before } = (await outlookConnectionOf(userId))!
    await expireOutlookAccess(userId)
    await syncNow(page)
    expect((await outlookConnectionOf(userId))!.refreshToken).not.toBe(before)
    // A real load: the same address with a hash would keep the last status line.
    await page.reload()
    await expect(picker(page).getByRole('status')).toBeEmpty()
    await page.waitForLoadState('networkidle')
  }
  expect(await startsOf(userId, FAKE_OUTLOOK_SERIES.subject)).toEqual(standups)
  expect(await startsOf(userId, FAKE_OUTLOOK_ONE_OFF.subject)).toEqual(planning)

  const day = new Date(monday).toISOString().slice(0, 10)
  await page.goto(`/calendar?view=day&date=${day}`)
  await expect(page.getByText(FAKE_OUTLOOK_ONE_OFF.subject).first()).toBeVisible()
  // The series starts at 03:30 UTC, which the day view folds away as asleep.
  await page.getByRole('switch', { name: 'Show sleeping hours' }).click()
  await expect(page.getByText(FAKE_OUTLOOK_SERIES.subject).first()).toBeVisible()

  // Disconnect, removing what was imported: the one marked fixed stays.
  const [fixed] = (await eventsOfUser(userId)).filter(
    ({ title }) => title === FAKE_OUTLOOK_ONE_OFF.subject,
  )
  await fixEventOf(userId, fixed!.id)
  await openSettings(page)
  await outlook(page).getByRole('button', { name: 'Disconnect' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Disconnect Outlook Calendar?' })
  await dialog.getByRole('radio', { name: 'Remove upcoming ones' }).click()
  await dialog.getByRole('button', { name: 'Disconnect' }).click()
  await expect(outlook(page).getByText(/^Not connected\./)).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  await expect(outlook(page).getByRole('status')).toContainText('Microsoft may still list it')
  await expect(picker(page)).toHaveCount(0)
  await expectAccessible(page)
  expect(await outlookConnectionOf(userId)).toBeNull()
  await expect
    .poll(async () => (await eventsOfUser(userId)).map(({ title }) => title), {
      timeout: SETTLE_TIMEOUT_MS,
    })
    .toEqual([FAKE_OUTLOOK_ONE_OFF.subject])
})

for (const [reason, words] of [
  ['cancelled', /^You cancelled at Microsoft/],
  ['admin-approval', /^Your organization has to approve Cybond first/],
] as const) {
  test(`says so when Microsoft sends the person back ${reason}`, async ({ page, userId }) => {
    test.setTimeout(TEST_TIMEOUT_MS)
    await atMicrosoft(page, FAKE_MICROSOFT_REFUSAL_COOKIE, reason)
    await openSettings(page)
    await connect(page, 'Connect')
    await expect(integrations(page).getByRole('alert')).toHaveText(words, {
      timeout: SETTLE_TIMEOUT_MS,
    })
    await expect(outlook(page).getByText(/^Not connected\./)).toBeVisible()
    expect(await outlookConnectionOf(userId)).toBeNull()
  })
}

for (const theme of THEMES) {
  test(`asks for a reconnect once Microsoft took the access away, with no axe violations in the ${theme} theme`, async ({
    page,
    userId,
  }) => {
    test.setTimeout(TEST_TIMEOUT_MS)
    await seedRevokedOutlook(userId, accountId(userId))
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await openSettings(page)
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    await picker(page).getByRole('button', { name: 'Load calendars' }).click()
    await expect
      .poll(async () => (await outlookConnectionOf(userId))?.status, {
        timeout: SETTLE_TIMEOUT_MS,
      })
      .toBe('reconnect_needed')

    await page.goto('/calendar')
    await expect(page.getByText(NO_ACCESS)).toBeVisible()
    await expectAccessible(page)
    await page.getByText(NO_ACCESS).getByRole('link', { name: 'Settings' }).click()
    await expect(outlook(page).getByText(NO_ACCESS)).toBeVisible()
    await page.waitForLoadState('networkidle')

    // Another account is refused: the one it was connected to still holds the place.
    await atMicrosoft(page, FAKE_MICROSOFT_ACCOUNT_COOKIE, `other-${userId}`)
    await connect(page, 'Reconnect')
    await expect(integrations(page).getByRole('alert')).toHaveText(
      /^That is a different Microsoft account/,
      { timeout: SETTLE_TIMEOUT_MS },
    )
    await page.waitForLoadState('networkidle')
    await atMicrosoft(page, FAKE_MICROSOFT_ACCOUNT_COOKIE, userId)
    await connect(page, 'Reconnect')
    await expectConnected(page)
    expect((await outlookConnectionOf(userId))?.status).toBe('active')

    await picker(page).getByRole('button', { name: 'Load calendars' }).click()
    await expect(calendarBox(page, FAKE_OUTLOOK_TEAM.name)).toBeVisible()
    await expectAccessible(page)
    await page.goto('/calendar')
    await expect(page.getByText(NO_ACCESS)).toHaveCount(0)
  })
}
