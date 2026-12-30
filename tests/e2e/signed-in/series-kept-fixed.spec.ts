import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import {
  KEPT_FIXED_DAY,
  KEPT_FIXED_FREE_DAYS,
  KEPT_FIXED_START_MINUTES,
  KEPT_FIXED_TITLE,
  createSession,
  deleteSession,
  deleteUser,
  eventsOfUser,
  seedKeptFixedUser,
  seriesOfUser,
  type KeptFixedUser,
  type StoredUserEvent,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// #285: a series rule change and "Delete future events too" keep an upcoming
// occurrence the person marked fixed on its own, and both series dialogs say
// so. The unit suites mock the database, so the count query, the two DELETEs
// and the rebuild's fixed-day skip are proven on Postgres here. Each test
// signs in as its OWN fresh user (`seedKeptFixedUser`), because a rule edit
// regenerates the coming eight weeks of that user's calendar.
const test = base.extend<{ readonly keptUser: KeptFixedUser }>({
  timezoneId: E2E_TIMEZONE,
  viewport: { width: 1280, height: 800 },
  keptUser: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedKeptFixedUser()
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(user)
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
/** The line names no reason: the edit form counts Google-linked rows, the delete dialog checked-in ones (#481, #795). */
const KEPT_LINE = '1 occurrence is kept.'
// The rule edit: the start moves an hour earlier, so a rebuilt slot on the
// kept occurrence's day would sit beside it, not on its instant.
const EDITED_START_HOUR = 9
const EDITED_START_MINUTES = EDITED_START_HOUR * 60
const SETTLE_TIMEOUT_MS = 10_000
// Each hydration probe waits this long for the dialog before pressing again.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 2_000

function isoDay(date: Date | null): string {
  return date === null ? 'none' : date.toISOString().slice(0, 10)
}

/** The UTC start `minutes` into the day `day` days from the user's seeding day. */
function startOn(user: KeptFixedUser, day: number, minutes: number): string {
  return new Date(user.dayStartMs + day * DAY_MS + minutes * MINUTE_MS).toISOString()
}

/** The user's pending events still ahead of now, earliest first. */
function upcoming(rows: readonly StoredUserEvent[]): StoredUserEvent[] {
  const now = Date.now()
  return rows.filter(
    (row) => row.status === 'pending' && row.startAt !== null && row.startAt.getTime() > now,
  )
}

async function openEvents(page: Page): Promise<void> {
  await page.goto('/events')
  await expect(page.getByRole('heading', { level: 1, name: 'Events' })).toBeVisible()
}

/** The series' entry in the Events list. */
function seriesEntry(page: Page): Locator {
  return page
    .locator('li')
    .filter({ has: page.getByRole('heading', { level: 3, name: KEPT_FIXED_TITLE, exact: true }) })
}

test('a rule edit says one occurrence is kept, and keeps it alone on its day', async ({
  page,
  keptUser,
}) => {
  // No wait on the page heading: the open dialog hides the page behind it
  // from the accessibility tree.
  await page.goto(`/events?edit=${keptUser.seriesId}`)
  const dialog = page.getByRole('dialog', { name: 'Edit series' })
  await expect(dialog).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  const line = dialog.getByTestId('kept-fixed-line')
  await expect(line).toHaveText(KEPT_LINE)
  const save = dialog.getByRole('button', { name: 'Save' })
  await expect(save).toHaveAccessibleDescription(KEPT_LINE)

  const startHour = dialog.getByRole('spinbutton', { name: 'Start time hour' })
  await startHour.fill(String(EDITED_START_HOUR))
  await startHour.press('Tab')
  await save.click()
  await expect(dialog).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })

  // The dialog closing is the UI's word; the stored rule is the write's.
  await expect
    .poll(async () => (await seriesOfUser(keptUser.id))[0]?.startMinutes, {
      timeout: SETTLE_TIMEOUT_MS,
    })
    .toBe(EDITED_START_MINUTES)

  const rows = await eventsOfUser(keptUser.id)
  const kept = rows.find((row) => row.id === keptUser.fixedId)
  expect(kept).toMatchObject({
    startAt: keptUser.fixedStartAt,
    fixed: true,
    seriesId: keptUser.seriesId,
    status: 'pending',
  })
  // The completed occurrence behind now is untouched, the two free upcoming
  // ones were replaced.
  expect(rows.find((row) => row.id === keptUser.pastId)?.status).toBe('completed')
  const ids = rows.map((row) => row.id)
  for (const id of keptUser.freeIds) expect(ids).not.toContain(id)

  const ahead = upcoming(rows)
  const keptDay = isoDay(keptUser.fixedStartAt)
  expect(ahead.filter((row) => isoDay(row.startAt) === keptDay).map((row) => row.id)).toEqual([
    keptUser.fixedId,
  ])
  // Every other upcoming occurrence follows the new rule, one per day, and
  // the days the old free occurrences held are rebuilt at the new time.
  const rebuilt = ahead.filter((row) => row.id !== keptUser.fixedId)
  const rebuiltStarts = rebuilt.map((row) => row.startAt?.toISOString())
  for (const day of KEPT_FIXED_FREE_DAYS) {
    expect(rebuiltStarts).toContain(startOn(keptUser, day, EDITED_START_MINUTES))
  }
  for (const row of rebuilt) {
    expect(row.startAt?.getUTCHours()).toBe(EDITED_START_HOUR)
    expect(row.fixed).toBe(false)
    expect(row.seriesId).toBe(keptUser.seriesId)
  }
  expect(new Set(ahead.map((row) => isoDay(row.startAt))).size).toBe(ahead.length)
})

test('"Delete future events too" says one occurrence is kept, and leaves it as a one-off', async ({
  page,
  keptUser,
}) => {
  await openEvents(page)
  const question = page.getByRole('alertdialog', { name: 'Delete this series?' })
  // Retried until hydration makes the row's button live. The question waits for
  // its counts, so one that is up is not pressed past.
  await expect(async () => {
    if (!(await question.isVisible())) {
      await seriesEntry(page)
        .getByRole('button', { name: `Delete series: ${KEPT_FIXED_TITLE}` })
        .click({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
    }
    await expect(question).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  await expect(question.getByRole('status')).toHaveText(KEPT_LINE)

  await question.getByRole('button', { name: 'Delete future events too' }).click()
  await expect(question).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
  await expect
    .poll(async () => (await seriesOfUser(keptUser.id)).length, { timeout: SETTLE_TIMEOUT_MS })
    .toBe(0)

  // Only the completed occurrence and the fixed one remain, both unlinked.
  const rows = await eventsOfUser(keptUser.id)
  expect(rows.map((row) => row.id)).toEqual([keptUser.pastId, keptUser.fixedId])
  expect(rows[1]).toMatchObject({
    startAt: new Date(startOn(keptUser, KEPT_FIXED_DAY, KEPT_FIXED_START_MINUTES)),
    fixed: true,
    seriesId: null,
    status: 'pending',
  })
  expect(rows[0]).toMatchObject({ seriesId: null, status: 'completed' })

  // The kept occurrence is now an upcoming one-off; the completed one is in Past.
  await expect(
    page
      .getByRole('list', { name: /^Upcoming, \d+$/ })
      .getByRole('button', { name: `Delete event: ${KEPT_FIXED_TITLE}`, exact: true }),
  ).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Past, 1', exact: true })).toBeVisible()
})
