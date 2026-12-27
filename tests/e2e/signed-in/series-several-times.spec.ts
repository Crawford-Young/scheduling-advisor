import type { Locator, Page, Request } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { SERIES_CHANGED } from '@/lib/refusals'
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
const EDIT_BUTTON = `Edit series: ${EVENTS_TABLE_TITLES.mobility}`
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
  const dialog = page.getByRole('dialog', { name: 'Edit series' })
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

/** How far, in pixels, the furthest button reaches past the dialog's right edge or left edge. */
function overhang(dialog: Locator): Promise<number> {
  return dialog.evaluate((node) => {
    const box = node.getBoundingClientRect()
    return Math.max(
      ...Array.from(node.querySelectorAll('button'), (button) => {
        const { left, right } = button.getBoundingClientRect()
        return Math.max(right - box.right, box.left - left)
      }),
    )
  })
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

// The label with the weekday and the time is the widest choice, and all four sit in one row.
test('the scope question holds all its choices inside it', async ({ page, seriesUser }) => {
  const day = nextWednesday()
  const added = await openEdit(page, seriesUser)
  await addEvening(added)
  await save(added)
  // The 12-hour clock has the longer label.
  await setUse24h(seriesUser.id, false)
  const region = await openCalendar(page, 'day', day)
  await chip(region, EVENING_TITLE).press('Enter')
  const popover = page.getByRole('dialog', { name: EVENING_TITLE, exact: true })
  await popover.getByRole('button', { name: 'Edit', exact: true }).click()
  await popover.getByRole('button', { name: 'Save', exact: true }).click()
  const edit = page.getByRole('dialog', { name: 'Edit event' })
  await edit.getByLabel('Title').first().fill(`${EVENING_TITLE} longer`)
  await edit.getByRole('button', { name: 'Save', exact: true }).click()
  const question = page.getByRole('alertdialog', { name: 'This event repeats' })
  await expect(question.getByRole('button', { name: 'Every Wednesday, 6:00 PM' })).toBeVisible()
  await expect(question.getByRole('button')).toHaveCount(4)
  for (const width of [1280, 640, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await expect
      .poll(() => overhang(question), { message: `at ${width}px`, timeout: SETTLE_TIMEOUT_MS })
      .toBeLessThanOrEqual(0)
  }
})

/** Whether this request is a refresh of the Events page's own rows. */
function isEventsRefresh(request: Request): boolean {
  return (
    request.method() === 'GET' &&
    new URL(request.url()).pathname === '/events' &&
    request.headers()['rsc'] !== undefined
  )
}

/** Holds every refresh of the Events page from now on, until the answer is called. */
async function holdRefresh(page: Page): Promise<() => void> {
  let release = (): void => undefined
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/*', async (route) => {
    if (!isEventsRefresh(route.request())) return route.fallback()
    await released
    await route.continue()
  })
  return () => release()
}

/** Opens the edit dialog from the series' own row. */
async function openFromRow(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: EDIT_BUTTON }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Edit series' })
  await expect(dialog).toBeVisible()
  return dialog
}

async function setStartHour(dialog: Locator, hour: number): Promise<void> {
  const field = startHour(dialog)
  await field.fill(String(hour))
  await field.press('Tab')
}

function startHour(dialog: Locator): Locator {
  return dialog.getByRole('spinbutton', { name: 'Start time hour' })
}

/** The hours the series' events of one day start at. */
async function hoursOn(user: EventsTableUser, day: number): Promise<readonly number[]> {
  return (await eventsOfUser(user.id))
    .filter(({ seriesId }) => seriesId === user.seriesIds.mobility)
    .flatMap(({ startAt }) => (startAt === null ? [] : [(startAt.getTime() - day) / HOUR_MS]))
    .filter((hour) => hour >= 0 && hour < DAY_MS / HOUR_MS)
}

// The refresh after a save is held until the dialog is open again, so the page
// still has the row from before that save.
test('a time changed twice in a row is saved twice, and one changed on another page is kept', async ({
  page,
  context,
  seriesUser,
}) => {
  const day = nextWednesday()
  await page.goto('/events')
  await expect(page.getByRole('button', { name: EDIT_BUTTON }).first()).toBeVisible({
    timeout: PAGE_READY_TIMEOUT_MS,
  })
  await page.waitForLoadState('networkidle')

  const release = await holdRefresh(page)
  const first = await openFromRow(page)
  await setStartHour(first, MORNING_HOUR + 1)
  await save(first)
  const second = await openFromRow(page)
  await expect(startHour(second)).toHaveValue(/^0?8$/)
  release()
  await setStartHour(second, MORNING_HOUR + 2)
  await save(second)
  await expect
    .poll(() => hoursOn(seriesUser, day), { timeout: SETTLE_TIMEOUT_MS })
    .toEqual([MORNING_HOUR + 2])

  await page.waitForLoadState('networkidle')
  const third = await openFromRow(page)
  const other = await context.newPage()
  const elsewhere = await openEdit(other, seriesUser)
  await setStartHour(elsewhere, MORNING_HOUR + 3)
  await save(elsewhere)
  await setStartHour(third, MORNING_HOUR + 4)
  await third.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.locator('[data-sonner-toast]', { hasText: SERIES_CHANGED })).toBeVisible()
  expect(await hoursOn(seriesUser, day)).toEqual([MORNING_HOUR + 3])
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
