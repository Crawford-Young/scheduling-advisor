import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { chip, openCalendar } from '../support/calendar'
import {
  EVENTS_TABLE_TITLES,
  createSession,
  deleteSession,
  deleteUser,
  eventsOfUser,
  seedEventsTableUser,
  seedSeriesOccurrence,
  setAwakeAllDay,
  setUse24h,
  type EventsTableUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// Several times a day in one series (cybond-specs#58). The unit suites mock the
// database and the generation, so the dialog's "Add a time", the stored list
// and the events it makes are proven on Postgres here. Each test signs in as
// its OWN fresh user, because a rule edit rebuilds that user's coming weeks.
const test = base.extend<{ readonly seriesUser: EventsTableUser }>({
  timezoneId: E2E_TIMEZONE,
  viewport: { width: 1280, height: 800 },
  seriesUser: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedEventsTableUser()
      // A 24-hour clock, so the time fields need no AM/PM switch.
      await setUse24h(user.id, true)
      await setAwakeAllDay(user.id)
      // The seed stores no session that far ahead, and adding a time makes only its own events.
      const morning = nextWednesday() + MORNING_HOUR * HOUR_MS
      await seedSeriesOccurrence(
        user.id,
        user.seriesIds.mobility,
        EVENTS_TABLE_TITLES.mobility,
        new Date(morning),
        new Date(morning + MORNING_LENGTH_MIN * MINUTE_MS),
      )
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

const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const PAGE_READY_TIMEOUT_MS = 30_000
const THEMES = ['light', 'dark'] as const
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const DAYS_PER_WEEK = 7
const WEDNESDAY = 3
// The seeded series runs Monday, Wednesday and Friday at 07:00.
const MORNING_HOUR = 7
const MORNING_LENGTH_MIN = 30
const EVENING_TITLE = 'Evening stretch'
const EVENING_HOUR = 18
const EVENING_LENGTH_MIN = 45

/** The UTC midnight of the first Wednesday after today. */
function nextWednesday(): number {
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS
  const ahead = (WEDNESDAY - new Date(today).getUTCDay() + DAYS_PER_WEEK) % DAYS_PER_WEEK
  return today + (ahead === 0 ? DAYS_PER_WEEK : ahead) * DAY_MS
}

/** Opens the seeded series' edit dialog; the page behind it is hidden from the tree. */
async function openEdit(page: Page, user: EventsTableUser): Promise<Locator> {
  await page.goto(`/events?edit=${user.seriesIds.mobility}`)
  const dialog = page.getByRole('dialog', { name: 'Edit event' })
  await expect(dialog).toBeVisible({ timeout: PAGE_READY_TIMEOUT_MS })
  return dialog
}

/** Adds a time and gives it the evening's start, length and title. */
async function addEvening(dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Add a time' }).click()
  const hour = dialog.getByRole('spinbutton', { name: 'Time 2 start hour' })
  await hour.fill(String(EVENING_HOUR))
  await hour.press('Tab')
  await dialog.getByRole('spinbutton', { name: 'Time 2 length' }).fill(String(EVENING_LENGTH_MIN))
  await dialog.getByRole('textbox', { name: 'Time 2 title' }).fill(EVENING_TITLE)
}

async function save(dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
}

/** The series' stored events of one day, as [title, start, minutes]. */
async function eventsOn(user: EventsTableUser, day: number): Promise<readonly unknown[]> {
  return (await eventsOfUser(user.id))
    .filter(
      ({ seriesId, startAt }) =>
        seriesId === user.seriesIds.mobility &&
        startAt !== null &&
        startAt.getTime() >= day &&
        startAt.getTime() < day + DAY_MS,
    )
    .map((e) => [e.title, e.startAt, (e.endAt!.getTime() - e.startAt!.getTime()) / MINUTE_MS])
}

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

test('a second time added to a series puts both events on its days, and removing it takes them off', async ({
  page,
  seriesUser,
}) => {
  const day = nextWednesday()
  const added = await openEdit(page, seriesUser)
  await addEvening(added)
  await save(added)
  await expect
    .poll(() => eventsOn(seriesUser, day), { timeout: SETTLE_TIMEOUT_MS })
    .toEqual([
      [EVENTS_TABLE_TITLES.mobility, new Date(day + MORNING_HOUR * HOUR_MS), MORNING_LENGTH_MIN],
      [EVENING_TITLE, new Date(day + EVENING_HOUR * HOUR_MS), EVENING_LENGTH_MIN],
    ])

  const region = await openCalendar(page, 'day', day)
  await expect(chip(region, EVENTS_TABLE_TITLES.mobility)).toHaveCount(1)
  await expect(chip(region, EVENING_TITLE)).toHaveCount(1)

  const reopened = await openEdit(page, seriesUser)
  await reopened.getByRole('button', { name: 'Remove time 2' }).click()
  await save(reopened)
  await expect
    .poll(async () => (await eventsOn(seriesUser, day)).length, { timeout: SETTLE_TIMEOUT_MS })
    .toBe(1)
  expect(await eventsOn(seriesUser, day)).toEqual([
    [EVENTS_TABLE_TITLES.mobility, new Date(day + MORNING_HOUR * HOUR_MS), MORNING_LENGTH_MIN],
  ])
})

for (const theme of THEMES) {
  test(`the times a day have no WCAG AA axe violations in the ${theme} theme`, async ({
    page,
    seriesUser,
  }) => {
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    const dialog = await openEdit(page, seriesUser)
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    await addEvening(dialog)
    // An emptied length shows its message, so that is swept too.
    await dialog.getByRole('spinbutton', { name: 'Time 2 length' }).fill('')
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}
