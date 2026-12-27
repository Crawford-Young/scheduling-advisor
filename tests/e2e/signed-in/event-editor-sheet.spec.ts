import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { backGuardGone } from '../support/back-guard'
import {
  changePlaceAndTimeOf,
  createSession,
  deleteEventOf,
  deleteSession,
  deleteUser,
  eventsWithDetailsOf,
  executeRaw,
  readTitlePlaceAndTime,
  seedGearSeries,
  seedGoalsUser,
  seedTemplates,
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

// #799: one event editor. The calendar and the Events page open the same sheet
// for an event, with the same fields and buttons, and each saves through it.
// Happy-dom has no layout, so where the sheet sits is measured here. Each test
// signs in as its own fresh user, deleted afterwards.
const PHONE_VIEWPORT = { width: 390, height: 844 }
const DESKTOP_VIEWPORT = { width: 1440, height: 900 }
const VIEWPORTS = [PHONE_VIEWPORT, DESKTOP_VIEWPORT] as const
const THEMES = ['light', 'dark'] as const
// The panel's width from `sm` up (`max-w-lg`).
const PANEL_WIDTH_PX = 512
const PHONE_MAX_WIDTH_PX = 640
const TOUCH_TARGET_PX = 44
const COLD_ROUTE_TIMEOUT_MS = 90_000
const HYDRATION_ATTEMPT_TIMEOUT_MS = 2_000
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
// Two days ahead: upcoming on the Events page, and asks for no check-in.
const DAYS_AHEAD = 2
const START_HOUR_UTC = 10
// A press this far in from a chip's left edge lands on its title.
const CHIP_GRIP_INSET_PX = 12
const EVENT_TITLE = 'Dentist appointment'
const TEMPLATE_NAME = 'Clinic visit'
const SERIES_TITLE = 'Evening swim'
// `seedGearSeries` puts the series' one event a week from today.
const SERIES_DAYS_AHEAD = 7
const ELSEWHERE_PLACE = 'Room 4'
const DISCARD_QUESTION = 'Discard your changes?'
// The page before the one with the editor: where Back leads once nothing is open.
const PAGE_BEFORE = '/goals'

type Theme = (typeof THEMES)[number]
type EntryPoint = 'calendar' | 'events'
const ENTRY_POINTS: readonly EntryPoint[] = ['calendar', 'events']

test.use({ timezoneId: E2E_TIMEZONE })

let userId: string | null = null
let sessionToken: string | null = null

test.beforeEach(async ({ context, baseURL }) => {
  test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  userId = (await seedGoalsUser()).id
  await setUse24h(userId, true)
  const start = eventDay() + START_HOUR_UTC * HOUR_MS
  await seedTemplateSourceEvent(userId, {
    title: EVENT_TITLE,
    startAt: new Date(start),
    endAt: new Date(start + HOUR_MS),
    color: 'green',
    details: [],
    // A tracked event has one field more, Remind me.
    tracked: true,
  })
  await seedTemplates(userId, [
    {
      name: TEMPLATE_NAME,
      title: TEMPLATE_NAME,
      durationMinutes: 30,
      allDay: false,
      color: 'green',
      details: [],
    },
  ])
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

/** The event's day: DAYS_AHEAD from today, at midnight UTC. */
function eventDay(): number {
  const now = new Date()
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + DAYS_AHEAD * DAY_MS
}

/** The titles stored for the signed-in user. */
async function storedTitles(): Promise<string[]> {
  if (userId === null) throw new Error('No signed-in user; beforeEach did not run')
  return (await eventsWithDetailsOf(userId)).map((event) => event.title)
}

async function deleteStoredEvents(): Promise<void> {
  if (userId === null) throw new Error('No signed-in user; beforeEach did not run')
  for (const event of await eventsWithDetailsOf(userId)) await deleteEventOf(userId, event.id)
}

async function settle(page: Page): Promise<void> {
  // A browser's first load re-reads the page once for its time zone, which
  // `networkidle` can miss. Landing after a test deleted the event, it takes the
  // row away, and the open editor with it.
  await page.waitForSelector(SETTLED_SELECTOR, { state: 'attached' })
  // The route's reveal is a view transition; while it runs every press hits <html>.
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
  )
  await page.waitForLoadState('networkidle')
}

/** Opens the editor the way each page does: the chip's popover, or the row's Edit button. */
async function openEditor(
  page: Page,
  from: EntryPoint,
  title: string = EVENT_TITLE,
  day: number = eventDay(),
  typedInPopover?: string,
): Promise<Locator> {
  const sheet = page.getByRole('dialog', { name: 'Edit event' })
  if (from === 'events') {
    await page.goto('/events')
    const edit = page.getByRole('button', { name: `Edit event: ${title}` })
    await expect(edit).toBeVisible()
    await settle(page)
    // A press before hydration is lost.
    await expect(async () => {
      if (!(await sheet.isVisible())) await edit.click({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
      await expect(sheet).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
    }).toPass()
    return sheet
  }
  const date = new Date(day).toISOString().slice(0, 10)
  await page.goto(`/calendar?view=day&date=${date}`)
  const chip = page.getByRole('button', { name: new RegExp(`^${title}\\s*, \\d`) })
  await expect(chip).toBeVisible()
  await settle(page)
  await chip.scrollIntoViewIfNeeded()
  const box = await chip.boundingBox()
  if (box === null) throw new Error(`${title} has no box`)
  await page.mouse.click(box.x + CHIP_GRIP_INSET_PX, box.y + box.height / 2)
  const popover = page.getByRole('dialog', { name: title, exact: true })
  await popover.getByRole('button', { name: 'Edit', exact: true }).click()
  if (typedInPopover !== undefined) {
    await page.getByRole('dialog').getByRole('textbox', { name: 'Title' }).fill(typedInPopover)
  }
  await popover.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(sheet).toBeVisible()
  return sheet
}

/** The sheet's box once its slide in has ended. */
async function restingBox(sheet: Locator): Promise<{ x: number; y: number; w: number; h: number }> {
  await sheet.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished))
  })
  const box = await sheet.boundingBox()
  if (box === null) throw new Error('The sheet has no box')
  return { x: box.x, y: box.y, w: box.width, h: box.height }
}

for (const viewport of VIEWPORTS) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('the calendar and the Events page open the same sheet (#799)', async ({ page }) => {
      const phone = viewport.width < PHONE_MAX_WIDTH_PX
      const width = phone ? viewport.width : PANEL_WIDTH_PX
      const contents: string[] = []
      for (const from of ENTRY_POINTS) {
        const sheet = await openEditor(page, from)
        expect(await restingBox(sheet), from).toEqual({
          x: viewport.width - width,
          y: 0,
          w: width,
          h: viewport.height,
        })
        // Typing lands in the title, not on the X.
        await expect(sheet.getByRole('textbox', { name: 'Title' })).toBeFocused()
        await expect(sheet.getByRole('combobox', { name: 'Remind me' })).toBeVisible()
        // The buttons stay in view whatever the fields' scroll; the X takes a thumb.
        for (const name of ['Cancel', 'Save']) {
          await expect(sheet.getByRole('button', { name, exact: true })).toBeInViewport({
            ratio: 1,
          })
        }
        const close = await sheet.getByRole('button', { name: 'Close' }).boundingBox()
        expect(close?.width).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
        expect(close?.height).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
        await sheet.getByRole('button', { name: 'Add from template' }).click()
        await expect(page.getByRole('menuitem', { name: TEMPLATE_NAME })).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(page.getByRole('menu')).toHaveCount(0)
        contents.push(await sheet.ariaSnapshot())
      }
      const [calendar, events] = contents
      expect(events).toBe(calendar)
    })

    test('a refused save leaves the buttons clear of its notice', async ({ page }) => {
      const sheet = await openEditor(page, 'events')
      await restingBox(sheet)
      // Gone since the page was read, so the save is refused and the sheet stays.
      await deleteStoredEvents()
      const save = sheet.getByRole('button', { name: 'Save', exact: true })
      await save.click()
      const notice = page.locator('[data-sonner-toast]', {
        hasText: 'This event was deleted elsewhere.',
      })
      await expect(notice).toBeVisible()
      await expectClearOf(notice, save)
      // The note that blocks Save stacks above the buttons on a phone.
      await sheet.getByRole('textbox', { name: 'Title' }).fill('')
      const reason = sheet.getByText('Add a title to save.')
      await expect(reason).toBeVisible()
      await expectClearOf(notice, reason)
    })

    for (const from of ENTRY_POINTS) {
      test(`a change made from ${from} is saved`, async ({ page }) => {
        const renamed = `${EVENT_TITLE}, moved`
        const sheet = await openEditor(page, from)
        await sheet.getByRole('textbox', { name: 'Title' }).fill(renamed)
        await sheet.getByRole('button', { name: 'Save', exact: true }).click()
        await expect(sheet).toHaveCount(0)
        await expect.poll(storedTitles).toEqual([renamed])
      })
    }
  })
}

for (const viewport of VIEWPORTS) {
  test.describe(`the browser's Back at ${viewport.width}px`, () => {
    test.use({ viewport })

    for (const from of ENTRY_POINTS) {
      test(`closes an unchanged editor on ${from}, then leaves`, async ({ page }) => {
        await openEditor(page, from)
        await page.keyboard.press('Escape')
        await expect(page.locator('[data-form-sheet]')).toHaveCount(0)
        await backGuardGone(page)
        await settle(page)
        const focusAfterEscape = await focused(page)
        if (from === 'events') expect(focusAfterEscape).toBe(`BUTTON Edit event: ${EVENT_TITLE}`)
        await page.goto(PAGE_BEFORE)
        const sheet = await openEditor(page, from)
        await restingBox(sheet)
        const url = page.url()
        await page.goBack()
        await expect(sheet).toHaveCount(0)
        await expect(discardQuestion(page)).toHaveCount(0)
        expect(page.url()).toBe(url)
        await backGuardGone(page)
        await settle(page)
        expect(await focused(page)).toBe(focusAfterEscape)
        await expectBackLeaves(page)
      })

      test(`asks before a change on ${from} is lost`, async ({ page }) => {
        const typed = `${EVENT_TITLE} at noon`
        await page.goto(PAGE_BEFORE)
        const sheet = await openEditor(page, from)
        await restingBox(sheet)
        const url = page.url()
        const title = page.locator('[data-form-sheet]').getByLabel('Title', { exact: true })
        await title.fill(typed)
        await countRouterWrites(page)
        const question = discardQuestion(page)
        const keep = question.getByRole('button', { name: 'Keep editing' })

        // The question opens where the pointer was left, and a button halfway
        // through its hover colours fails contrast.
        await page.mouse.move(0, 0)
        await page.goBack()
        await expect(question).toBeVisible()
        await expect(keep).toBeFocused()
        await settle(page)
        expect(await axeViolations(page)).toEqual([])
        // Back on the question, Escape on it and its own button all keep editing.
        for (const answer of [
          () => page.goBack(),
          () => page.keyboard.press('Escape'),
          () => keep.click(),
        ]) {
          await expect(question).toBeVisible()
          await answer()
          await expect(question).toHaveCount(0)
          await expect(title).toHaveValue(typed)
          await expect(title).toBeFocused()
          await page.goBack()
        }
        // Neither the router nor a listener of the page heard any of it.
        expect(await routerWrites(page)).toBe(0)
        await question.getByRole('button', { name: 'Discard' }).click()
        await expect(page.locator('[data-form-sheet]')).toHaveCount(0)
        expect(page.url()).toBe(url)
        expect(await storedTitles()).toEqual([EVENT_TITLE])
        await expectBackLeaves(page)
      })

      test(`leaves once after a save on ${from}, which showed`, async ({ page }) => {
        const renamed = `${EVENT_TITLE}, moved`
        await page.goto(PAGE_BEFORE)
        const sheet = await openEditor(page, from)
        await restingBox(sheet)
        const url = page.url()
        await sheet.getByRole('textbox', { name: 'Title' }).fill(renamed)
        await sheet.getByRole('button', { name: 'Save', exact: true }).click()
        await expect(sheet).toHaveCount(0)
        await expect(
          page.getByRole('button', {
            name: from === 'events' ? `Edit event: ${renamed}` : new RegExp(`^${renamed}\\s*, \\d`),
          }),
        ).toBeVisible()
        expect(page.url()).toBe(url)
        await expectBackLeaves(page)
      })
    }

    test('asks before a title typed in the popover is lost', async ({ page }) => {
      const typed = `${EVENT_TITLE} at noon`
      await page.goto(PAGE_BEFORE)
      const sheet = await openEditor(page, 'calendar', EVENT_TITLE, eventDay(), typed)
      await restingBox(sheet)
      await page.goBack()
      const question = discardQuestion(page)
      await expect(question).toBeVisible()
      await question.getByRole('button', { name: 'Keep editing' }).click()
      await expect(sheet.getByRole('textbox', { name: 'Title' })).toHaveValue(typed)
      expect(await storedTitles()).toEqual([EVENT_TITLE])
    })

    test('answers "This event repeats" as Cancel does, which keeps the edit', async ({ page }) => {
      if (userId === null) throw new Error('No signed-in user; beforeEach did not run')
      const seriesId = await seedGearSeries(userId, SERIES_TITLE, false)
      // Its 07:00 lies in the hours the calendar folds away as sleep.
      await executeRaw(
        `UPDATE events SET start_at = start_at + interval '4 hours', end_at = end_at + interval '4 hours' WHERE series_id = '${seriesId}'`,
      )
      await page.goto(PAGE_BEFORE)
      const day = eventDay() + (SERIES_DAYS_AHEAD - DAYS_AHEAD) * DAY_MS
      const sheet = await openEditor(page, 'calendar', SERIES_TITLE, day)
      await restingBox(sheet)
      const url = page.url()
      const typed = `${SERIES_TITLE}, longer`
      await sheet.getByRole('textbox', { name: 'Title' }).fill(typed)
      await sheet.getByRole('button', { name: 'Save', exact: true }).click()
      const question = page.getByRole('alertdialog', { name: 'This event repeats' })
      await expect(question).toBeVisible()
      await page.goBack()
      await expect(question).toHaveCount(0)
      const draft = page.locator('[data-form-sheet]')
      const title = draft.getByLabel('Title', { exact: true })
      await expect(title).toHaveValue(typed)
      expect(page.url()).toBe(url)
      expect(await storedTitles()).toEqual([EVENT_TITLE, SERIES_TITLE])
      await restingBox(draft)
      // Back on the kept edit asks before it is lost, as on the first one.
      await page.goBack()
      await expect(discardQuestion(page)).toBeVisible()
      await expect(title).toHaveValue(typed)
      await discardQuestion(page).getByRole('button', { name: 'Discard' }).click()
      await expect(draft).toHaveCount(0)
      expect(page.url()).toBe(url)
      expect(await storedTitles()).toEqual([EVENT_TITLE, SERIES_TITLE])
      await expectBackLeaves(page)
    })

    test('closes an editor opened by its link, through a reload', async ({ page }) => {
      if (userId === null) throw new Error('No signed-in user; beforeEach did not run')
      const seriesId = await seedGearSeries(userId, SERIES_TITLE, false)
      await page.goto(PAGE_BEFORE)
      await page.goto(`/events?edit=${seriesId}`)
      const sheet = page.getByRole('dialog', { name: 'Edit series' })
      await expect(sheet).toBeVisible()
      await settle(page)
      await page.reload()
      await expect(sheet).toBeVisible()
      await settle(page)
      await page.goBack()
      await expect(sheet).toHaveCount(0)
      await expect(page).toHaveURL(/\/events$/)
      await expectBackLeaves(page)
    })
  })
}

/** An instant on the event's day at this UTC hour. */
function eventDayAt(hour: number): Date {
  return new Date(eventDay() + hour * HOUR_MS)
}

/** The seeded event's place and hours, changed in the database while its sheet is open. */
async function changeElsewhere(startHour: number, endHour: number): Promise<string> {
  if (userId === null) throw new Error('No signed-in user; beforeEach did not run')
  const [event] = await eventsWithDetailsOf(userId)
  if (event === undefined) throw new Error('No seeded event')
  await changePlaceAndTimeOf(userId, event.id, {
    location: ELSEWHERE_PLACE,
    startAt: eventDayAt(startHour),
    endAt: eventDayAt(endHour),
  })
  return event.id
}

/** Types the hour the event ends at, on the 24-hour clock. */
async function typeEndHour(sheet: Locator, hour: number): Promise<void> {
  const field = sheet.getByRole('spinbutton', { name: 'End time hour' })
  await field.fill(String(hour))
  await field.press('Tab')
  await expect(field).toHaveAttribute('aria-valuenow', String(hour))
}

// The place and time change in the database while the sheet is open: a save
// sends only what was changed in the sheet, so what it did not touch stays.
for (const from of ENTRY_POINTS) {
  test.describe(`a save from ${from} over an event changed elsewhere`, () => {
    test.use({ viewport: DESKTOP_VIEWPORT })

    test('keeps the place and time when only the title was changed', async ({ page }) => {
      const renamed = `${EVENT_TITLE}, moved`
      const sheet = await openEditor(page, from)
      const id = await changeElsewhere(14, 15)
      await sheet.getByRole('textbox', { name: 'Title' }).fill(renamed)
      await sheet.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(sheet).toHaveCount(0)
      await expect
        .poll(() => readTitlePlaceAndTime(id))
        .toEqual({
          title: renamed,
          location: ELSEWHERE_PLACE,
          startAt: eventDayAt(14),
          endAt: eventDayAt(15),
        })
    })

    test('keeps the start when only the end was changed', async ({ page }) => {
      const sheet = await openEditor(page, from)
      const id = await changeElsewhere(9, 11)
      await typeEndHour(sheet, 12)
      await sheet.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(sheet).toHaveCount(0)
      await expect
        .poll(() => readTitlePlaceAndTime(id))
        .toEqual({
          title: EVENT_TITLE,
          location: ELSEWHERE_PLACE,
          startAt: eventDayAt(9),
          endAt: eventDayAt(12),
        })
    })

    test('saves nothing when the end would come before the start', async ({ page }) => {
      const sheet = await openEditor(page, from)
      const id = await changeElsewhere(14, 15)
      const changed = await readTitlePlaceAndTime(id)
      await typeEndHour(sheet, 12)
      await sheet.getByRole('button', { name: 'Save', exact: true }).click()
      const notice = page.locator('[data-sonner-toast]', {
        hasText: 'Your change would end before it starts.',
      })
      await expect(notice).toContainText('14:00 - 15:00')
      // The sheet is there still, over the time stored now.
      await expect(sheet).toBeVisible()
      await expect(sheet.getByRole('spinbutton', { name: 'Start time hour' })).toHaveAttribute(
        'aria-valuenow',
        '14',
      )
      expect(await readTitlePlaceAndTime(id)).toEqual(changed)
    })
  })
}

test('Escape closes the sheet and hands focus back to the row', async ({ page }) => {
  const sheet = await openEditor(page, 'events')
  await restingBox(sheet)
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await expect(page.getByRole('button', { name: `Edit event: ${EVENT_TITLE}` })).toBeFocused()
})

for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    for (const from of ENTRY_POINTS) {
      test(`the sheet from ${from} has no axe violations at ${viewport.width}px in ${theme}`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport)
        await setTheme(page, theme)
        const sheet = await openEditor(page, from)
        await restingBox(sheet)
        expect(await axeViolations(page)).toEqual([])
      })
    }
  }
}

/** `notice` ends above `target`; retried, because a toast slides in. */
async function expectClearOf(notice: Locator, target: Locator): Promise<void> {
  await expect(async () => {
    const top = (await target.boundingBox())?.y ?? 0
    const box = await notice.boundingBox()
    expect((box?.y ?? Infinity) + (box?.height ?? 0)).toBeLessThanOrEqual(top)
  }).toPass({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
}

async function setTheme(page: Page, theme: Theme): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
}

function discardQuestion(page: Page): Locator {
  return page.getByRole('alertdialog', { name: DISCARD_QUESTION })
}

/** One Back leads to the page before: the editor left no history entry behind. */
async function expectBackLeaves(page: Page): Promise<void> {
  await backGuardGone(page)
  await settle(page)
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`${PAGE_BEFORE}$`))
}

/** What has focus: its tag and its name. */
function focused(page: Page): Promise<string> {
  return page.evaluate(() => {
    const element = document.activeElement
    return `${element?.tagName} ${element?.getAttribute('aria-label') ?? ''}`
  })
}

/**
 * Counts the router's own writes to the history from now on: on a popstate it
 * hears, it writes its state to the entry it restores, without the guard's mark.
 */
async function countRouterWrites(page: Page): Promise<void> {
  await page.evaluate(() => {
    const counted = window as { routerWrites?: number }
    counted.routerWrites = 0
    const replace = window.history.replaceState.bind(window.history)
    window.history.replaceState = (...args) => {
      counted.routerWrites = (counted.routerWrites ?? 0) + 1
      replace(...args)
    }
    window.addEventListener('popstate', () => {
      counted.routerWrites = (counted.routerWrites ?? 0) + 1
    })
  })
}

function routerWrites(page: Page): Promise<number | undefined> {
  return page.evaluate(() => (window as { routerWrites?: number }).routerWrites)
}
