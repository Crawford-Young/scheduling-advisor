import { test, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteEventOf,
  deleteSession,
  deleteUser,
  eventsWithDetailsOf,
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
  // The route's reveal is a view transition; while it runs every press hits <html>.
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
  )
  await page.waitForLoadState('networkidle')
}

/** Opens the editor the way each page does: the chip's popover, or the row's Edit button. */
async function openEditor(page: Page, from: EntryPoint): Promise<Locator> {
  const sheet = page.getByRole('dialog', { name: 'Edit event' })
  if (from === 'events') {
    await page.goto('/events')
    const edit = page.getByRole('button', { name: `Edit event: ${EVENT_TITLE}` })
    await expect(edit).toBeVisible()
    await settle(page)
    // A press before hydration is lost.
    await expect(async () => {
      if (!(await sheet.isVisible())) await edit.click({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
      await expect(sheet).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
    }).toPass()
    return sheet
  }
  const date = new Date(eventDay()).toISOString().slice(0, 10)
  await page.goto(`/calendar?view=day&date=${date}`)
  const chip = page.getByRole('button', { name: new RegExp(`^${EVENT_TITLE}\\s*, \\d`) })
  await expect(chip).toBeVisible()
  await settle(page)
  await chip.scrollIntoViewIfNeeded()
  const box = await chip.boundingBox()
  if (box === null) throw new Error(`${EVENT_TITLE} has no box`)
  await page.mouse.click(box.x + CHIP_GRIP_INSET_PX, box.y + box.height / 2)
  const popover = page.getByRole('dialog', { name: EVENT_TITLE, exact: true })
  await popover.getByRole('button', { name: 'Edit', exact: true }).click()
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
      const notice = page.locator('[data-sonner-toast]', { hasText: 'Could not save event' })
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
