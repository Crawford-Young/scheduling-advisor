import type { Locator, Page, Request } from '@playwright/test'
import { test, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import {
  createSession,
  deleteSession,
  deleteUser,
  readEventSharing,
  readTitlePlaceAndTime,
  seedGoalsUser,
  seedTemplateSourceEvent,
  setUse24h,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { SETTLED_SELECTOR } from '../support/first-load'

// An event is edited and saved, and its chip's short form opened again before
// the page has the saved row. The refresh is held until that form is open, so
// its fields are older than the row the edit sheet then opens over. A save
// sends only what was typed.
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const START_HOUR_UTC = 10
const DESKTOP_VIEWPORT = { width: 1440, height: 900 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
// A press this far in from a chip's left edge lands on its title.
const CHIP_GRIP_INSET_PX = 12
const TITLE = 'Pottery class'
const RENAMED = 'Wheel throwing'
const PLACE = 'Studio Q'
const HOURS_IN_DAY = 24
const DRAG_STEPS = 12
const COLUMN_VIEWS = ['day', '3day', 'week'] as const

test.use({ timezoneId: E2E_TIMEZONE, viewport: DESKTOP_VIEWPORT })

let userId: string | null = null
let sessionToken: string | null = null
let eventId = ''

test.beforeEach(async ({ context, baseURL }) => {
  test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  userId = (await seedGoalsUser()).id
  await setUse24h(userId, true)
  eventId = await seedTemplateSourceEvent(userId, {
    title: TITLE,
    startAt: at(START_HOUR_UTC),
    endAt: at(START_HOUR_UTC + 1),
    color: 'green',
    details: [],
    tracked: false,
  })
  sessionToken = await createSession(userId)
  await context.addCookies([
    { name: SESSION_COOKIE, value: sessionToken, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
})

test.afterEach(async () => {
  if (sessionToken !== null) await deleteSession(sessionToken)
  if (userId !== null) await deleteUser(userId)
  userId = null
  sessionToken = null
})

/** Tomorrow at this UTC hour: it asks for no check-in. */
function at(hour: number): Date {
  const now = new Date()
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return new Date(today + DAY_MS + hour * HOUR_MS)
}

function chip(page: Page, title: string): Locator {
  return page.getByRole('button', { name: new RegExp(`^${title}\\s*, \\d`) })
}

function sheetOf(page: Page): Locator {
  return page.getByRole('dialog', { name: 'Edit event' })
}

/** The chip's popover, once it shows its short form. */
async function openShortForm(page: Page, title: string): Promise<Locator> {
  const target = chip(page, title)
  await expect(target).toBeVisible()
  await target.scrollIntoViewIfNeeded()
  const box = await target.boundingBox()
  if (box === null) throw new Error(`${title} has no box`)
  await page.mouse.click(box.x + CHIP_GRIP_INSET_PX, box.y + box.height / 2)
  const popover = page.getByRole('dialog')
  await popover.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(popover.getByRole('textbox', { name: 'Title' })).toHaveValue(title)
  return popover
}

async function saveIn(form: Locator): Promise<void> {
  await form.getByRole('button', { name: 'Save', exact: true }).click()
}

/** Whether this request is a refresh of the calendar's own rows. */
function isCalendarRefresh(request: Request): boolean {
  return (
    request.method() === 'GET' &&
    new URL(request.url()).pathname === '/calendar' &&
    request.headers()['rsc'] !== undefined
  )
}

interface HeldRefresh {
  /** How many refreshes are waiting. */
  readonly count: () => number
  readonly release: () => void
}

/** Holds every refresh of the calendar from now on, until released. */
async function holdRefresh(page: Page): Promise<HeldRefresh> {
  let held = 0
  let release = (): void => undefined
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/*', async (route) => {
    if (!isCalendarRefresh(route.request())) return route.fallback()
    held += 1
    await released
    await route.continue()
  })
  return { count: () => held, release: () => release() }
}

async function openCalendarOn(page: Page, view: (typeof COLUMN_VIEWS)[number]): Promise<void> {
  const date = at(0).toISOString().slice(0, 10)
  await page.goto(`/calendar?view=${view}&date=${date}`)
  await expect(chip(page, TITLE)).toBeVisible()
  await page.waitForSelector(SETTLED_SELECTOR, { state: 'attached' })
  await page.waitForLoadState('networkidle')
}

for (const view of COLUMN_VIEWS) {
  test(`keeps a title just saved when only the location is changed next, in ${view}`, async ({
    page,
  }) => {
    const sheet = sheetOf(page)
    await openCalendarOn(page, view)
    await saveIn(await openShortForm(page, TITLE))
    await sheet.getByRole('textbox', { name: 'Title' }).fill(RENAMED)
    const refresh = await holdRefresh(page)
    await saveIn(sheet)
    await expect(sheet).toHaveCount(0)
    await expect.poll(refresh.count).toBeGreaterThan(0)

    const shortForm = await openShortForm(page, TITLE)
    refresh.release()
    await expect(chip(page, RENAMED)).toBeAttached()
    await saveIn(shortForm)
    await expect(sheet.getByRole('textbox', { name: 'Title' })).toHaveValue(RENAMED)
    await sheet.getByRole('textbox', { name: 'Location' }).fill(PLACE)
    await saveIn(sheet)
    await expect(sheet).toHaveCount(0)

    await expect.poll(async () => (await readTitlePlaceAndTime(eventId))?.location).toBe(PLACE)
    expect(await readTitlePlaceAndTime(eventId)).toEqual({
      title: RENAMED,
      location: PLACE,
      startAt: at(START_HOUR_UTC),
      endAt: at(START_HOUR_UTC + 1),
    })
  })
}

// The level saved a moment ago stands, whether the sheet opens after the saved
// row lands or before it.
for (const landed of [true, false]) {
  test(`keeps the saved level when only the title changes, in a sheet opened ${landed ? 'after' : 'before'} the refresh`, async ({
    page,
  }) => {
    const sheet = sheetOf(page)
    await openCalendarOn(page, 'day')
    await saveIn(await openShortForm(page, TITLE))
    await sheet.getByRole('combobox', { name: 'Visibility', exact: true }).click()
    await page.getByRole('option', { name: /^Private/ }).click()
    const refresh = await holdRefresh(page)
    await saveIn(sheet)
    await expect(sheet).toHaveCount(0)
    await expect.poll(refresh.count).toBeGreaterThan(0)
    const saved = await readEventSharing(eventId)
    expect(saved?.visibility).toBe('private')

    const shortForm = await openShortForm(page, TITLE)
    if (landed) {
      const refreshed = page.waitForResponse((response) => isCalendarRefresh(response.request()))
      refresh.release()
      await (await refreshed).finished()
    }
    await saveIn(shortForm)
    await sheet.getByRole('textbox', { name: 'Title' }).fill(RENAMED)
    if (!landed) refresh.release()
    await saveIn(sheet)
    await expect(sheet).toHaveCount(0)

    await expect.poll(async () => (await readEventSharing(eventId))?.title).toBe(RENAMED)
    expect(await readEventSharing(eventId)).toEqual({ ...saved, title: RENAMED })
  })
}

test('a drag to the next day keeps a length saved just before it', async ({ page }) => {
  const sheet = sheetOf(page)
  await openCalendarOn(page, '3day')
  await saveIn(await openShortForm(page, TITLE))
  await sheet.getByRole('spinbutton', { name: 'End time hour' }).fill(String(START_HOUR_UTC + 3))
  const refresh = await holdRefresh(page)
  await saveIn(sheet)
  await expect(sheet).toHaveCount(0)
  await expect.poll(refresh.count).toBeGreaterThan(0)

  const box = await chip(page, TITLE).boundingBox()
  if (box === null) throw new Error('The chip has no box')
  const x = box.x + CHIP_GRIP_INSET_PX
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + box.width, y, { steps: DRAG_STEPS })
  await page.mouse.up()
  refresh.release()

  await expect
    .poll(async () => (await readTitlePlaceAndTime(eventId))?.startAt)
    .toEqual(at(HOURS_IN_DAY + START_HOUR_UTC))
  expect((await readTitlePlaceAndTime(eventId))?.endAt).toEqual(
    at(HOURS_IN_DAY + START_HOUR_UTC + 3),
  )
})
