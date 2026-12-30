import type { Locator, Page, Request } from '@playwright/test'
import { test, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import {
  changePlaceAndTimeOf,
  createSession,
  deleteSession,
  deleteUser,
  readEventTimes,
  seedGoalsUser,
  seedTimedEvent,
  setUse24h,
} from '../support/database'
import { SESSION_COOKIE, SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON } from '../support/e2e-config'
import { SETTLED_SELECTOR } from '../support/first-load'

// An event is changed elsewhere and the page's refresh brings the new row while
// that event is being dragged. The drag works from the event as the chip showed
// it at the press, so only what the drag itself changed is written over the row
// stored now.
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const DESKTOP_VIEWPORT = { width: 1440, height: 900 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
const TARGET = 'Pottery class'
const DRAGGED_FIRST = 'Choir practice'
const WITH_FORM = 'Study block'
const TARGET_HOUR = 10
const FIRST_HOUR = 13
const FORM_HOUR = 16
// A press this far in from a chip's left edge lands on its title.
const CHIP_GRIP_INSET_PX = 12
// Where down a one-hour chip to press it: inside its second quarter hour.
const MOVE_GRIP = 0.375
const RESIZE_INSET_PX = 3
const DRAG_STEPS = 12
const HALF = 0.5

test.use({ timezoneId: 'UTC', viewport: DESKTOP_VIEWPORT })

let userId = ''
let sessionToken: string | null = null
let targetId = ''

/** Tomorrow at this UTC hour: it asks for no check-in. */
function at(hour: number): Date {
  const now = new Date()
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return new Date(today + DAY_MS + hour * HOUR_MS)
}

test.beforeEach(async ({ context, baseURL, page }) => {
  test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  userId = (await seedGoalsUser()).id
  await setUse24h(userId, true)
  const seed = (title: string, hour: number): Promise<string> =>
    seedTimedEvent(userId, title, at(hour), at(hour + 1))
  targetId = await seed(TARGET, TARGET_HOUR)
  await seed(DRAGGED_FIRST, FIRST_HOUR)
  await seed(WITH_FORM, FORM_HOUR)
  sessionToken = await createSession(userId)
  await context.addCookies([
    { name: SESSION_COOKIE, value: sessionToken, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
  await page.goto(`/calendar?view=day&date=${at(0).toISOString().slice(0, 10)}`)
  await expect(chip(page, TARGET)).toBeVisible()
  await page.waitForSelector(SETTLED_SELECTOR, { state: 'attached' })
  await page.waitForLoadState('networkidle')
})

test.afterEach(async () => {
  if (sessionToken !== null) await deleteSession(sessionToken)
  if (userId !== '') await deleteUser(userId)
  userId = ''
  sessionToken = null
})

function chip(page: Page, title: string): Locator {
  return page.getByRole('button', { name: new RegExp(`^${title}\\s*, \\d`) })
}

async function boxOf(target: Locator): Promise<{ x: number; y: number; height: number }> {
  await target.scrollIntoViewIfNeeded()
  const box = await target.boundingBox()
  if (box === null) throw new Error('The chip has no box')
  return box
}

type Grip = 'move' | 'start' | 'end'

/** Presses the chip and drags it half an hour: the whole of it, or one edge. */
async function pressAndDrag(page: Page, title: string, grip: Grip): Promise<void> {
  const box = await boxOf(chip(page, title))
  const x = box.x + CHIP_GRIP_INSET_PX
  const y = {
    move: box.y + box.height * MOVE_GRIP,
    start: box.y + RESIZE_INSET_PX,
    end: box.y + box.height - RESIZE_INSET_PX,
  }[grip]
  // A start edge goes up, to lengthen; the rest goes down.
  const half = (grip === 'start' ? -box.height : box.height) * HALF
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y + half, { steps: DRAG_STEPS })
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
  readonly count: () => number
  /** Lets the refreshes go, and resolves once one has arrived. */
  readonly land: () => Promise<void>
}

/** Holds every refresh of the calendar from now on, until it is let land. */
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
  return {
    count: () => held,
    land: async () => {
      const arrived = page.waitForResponse((response) => isCalendarRefresh(response.request()))
      release()
      await (await arrived).finished()
      // Two frames, for the page to draw what arrived.
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      )
    },
  }
}

/** Drags another event and keeps its save's refresh waiting. */
async function saveAnotherWithItsRefreshHeld(page: Page): Promise<HeldRefresh> {
  const refresh = await holdRefresh(page)
  await pressAndDrag(page, DRAGGED_FIRST, 'move')
  await page.mouse.up()
  await expect.poll(refresh.count).toBeGreaterThan(0)
  return refresh
}

/** The target saved elsewhere with these hours. */
function changeElsewhere(startHour: number, endHour: number): Promise<void> {
  return changePlaceAndTimeOf(userId, targetId, {
    location: null,
    startAt: at(startHour),
    endAt: at(endHour),
  })
}

async function expectStored(startHour: number, endHour: number): Promise<void> {
  await expect
    .poll(async () => {
      const times = await readEventTimes(targetId)
      return [times?.startAt, times?.endAt]
    })
    .toEqual([at(startHour), at(endHour)])
}

interface DragCase {
  readonly grip: Grip
  readonly elsewhere: readonly [number, number]
  readonly stored: readonly [number, number]
}

const CASES: readonly DragCase[] = [
  // Changed elsewhere to these hours; dragged here; stored as these.
  { grip: 'move', elsewhere: [10, 12], stored: [10.5, 12.5] },
  { grip: 'start', elsewhere: [10, 12], stored: [9.5, 12] },
  { grip: 'end', elsewhere: [9, 11], stored: [9, 11.5] },
]

for (const { grip, elsewhere, stored } of CASES) {
  test(`drags the ${grip} of an event changed elsewhere while its refresh waits for a form`, async ({
    page,
  }) => {
    const refresh = await saveAnotherWithItsRefreshHeld(page)
    const other = await boxOf(chip(page, WITH_FORM))
    await page.mouse.click(other.x + CHIP_GRIP_INSET_PX, other.y + other.height * HALF)
    const popover = page.getByRole('dialog')
    await popover.getByRole('button', { name: 'Edit', exact: true }).click()
    await popover.getByRole('textbox', { name: 'Title' }).fill('Reading block')
    await changeElsewhere(...elsewhere)
    await refresh.land()
    await expect(popover).toBeVisible()

    await pressAndDrag(page, TARGET, grip)
    await page.mouse.up()

    await expectStored(...stored)
  })
}

test('drags an event whose change elsewhere arrives in the middle of the drag', async ({
  page,
}) => {
  const refresh = await saveAnotherWithItsRefreshHeld(page)
  await changeElsewhere(10, 12)
  await pressAndDrag(page, TARGET, 'move')
  await refresh.land()
  await page.mouse.up()

  await expectStored(10.5, 12.5)
})
