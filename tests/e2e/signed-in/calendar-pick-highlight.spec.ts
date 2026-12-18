import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { seededEventStart } from '../support/database'
import { SEEDED_TODAY_EVENT_TITLE } from '../support/e2e-config'

// cybond-specs#27 "Jump + highlight": a day picked in the title's date picker keeps the
// view, jumps there and marks that day in the grid, even inside the range
// already shown. The mark is app CSS over the library's cells (globals.css),
// so only a real browser can show it lands on the right cell and reads in both
// themes; happy-dom applies no stylesheet.
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const PHONE_VIEWPORT = { width: 375, height: 812 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const DAYS_PER_WEEK = 7
const DAY_MS = 86_400_000
// #754: Week is a rolling window from the day before its anchor, and a pick
// anchors it, so the picked day is always the second column.
const WEEK_LEAD_DAYS = -1
const WEEK_PICK_COLUMN = 1
// WCAG 1.4.11: a mark that conveys state needs 3:1 against what it sits on.
const MIN_NON_TEXT_CONTRAST = 3
const THEMES = ['light', 'dark'] as const

type View = 'day' | '3day' | 'week' | 'month'
type Theme = (typeof THEMES)[number]

const REGION_NAMES: Readonly<Record<View, string>> = {
  day: 'Day calendar',
  '3day': '3-day calendar',
  week: 'Week calendar',
  month: 'Month calendar',
}

/** `YYYY-MM-DD` of the seeded day (the browser and server both run in UTC). */
async function seededDay(): Promise<string> {
  return (await seededEventStart(SEEDED_TODAY_EVENT_TITLE)).toISOString().slice(0, 10)
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/**
 * A day in the rolling week anchored on `day` (the day before it to five days
 * after) and in its month, other than `day` itself (the picker shows one
 * month), or `day` when the window holds no other.
 */
function otherDayThisWeek(day: string): string {
  const first = addDays(day, WEEK_LEAD_DAYS)
  for (let i = 0; i < DAYS_PER_WEEK; i++) {
    const candidate = addDays(first, i)
    if (candidate !== day && candidate.slice(0, 7) === day.slice(0, 7)) return candidate
  }
  return day
}

/** The MiniMonth's name for a day: "Sunday, December 13, 2026". */
function miniMonthDayName(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

/** The Month grid's name for a day's number: "Sunday, December 13". */
function monthDayName(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

/** The `?date=` that shows `day` in `view`: Week's names its window's first day (#754). */
function weekUrlDate(view: View, day: string): string {
  return view === 'week' ? addDays(day, WEEK_LEAD_DAYS) : day
}

async function openView(page: Page, view: View, theme?: Theme): Promise<string> {
  if (theme !== undefined) {
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  }
  const today = await seededDay()
  await page.clock.setFixedTime(new Date(`${today}T12:20:00Z`))
  // Week opens on yesterday, so today is second, as with no date.
  await page.goto(`/calendar?view=${view}&date=${weekUrlDate(view, today)}`)
  if (theme !== undefined) {
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  }
  await expect(viewRegion(page, view)).toBeVisible()
  return today
}

function viewRegion(page: Page, view: View): Locator {
  return page.getByRole('region', { name: REGION_NAMES[view], exact: true })
}

function dayHeaders(page: Page, view: Exclude<View, 'month'>): Locator {
  return viewRegion(page, view).locator(':scope > .grid').first().locator(':scope > button')
}

/** The body grid's day columns (its children after the hour gutter). */
function dayColumns(page: Page, view: Exclude<View, 'month'>): Locator {
  return viewRegion(page, view).locator(':scope > .grid.relative > div:not(:first-child)')
}

function monthCells(page: Page): Locator {
  return viewRegion(page, 'month').getByRole('gridcell')
}

/** Picks `day` in the month calendar the header's title opens (cybond-specs#47). */
async function pickInPicker(page: Page, day: string): Promise<void> {
  await page.getByRole('button', { name: /^Choose date, / }).click()
  await page
    .getByRole('dialog', { name: 'Choose date' })
    .getByRole('button', { name: miniMonthDayName(day), exact: true })
    .click()
}

/** True when an element draws the inset ring the pick mark uses. */
function isMarked(target: Locator): Promise<boolean> {
  return target.evaluate((el) => getComputedStyle(el).boxShadow.includes('inset'))
}

/** Which of `targets` draw the pick ring, in order. */
async function marks(targets: Locator): Promise<boolean[]> {
  return Promise.all((await targets.all()).map(isMarked))
}

/**
 * The contrast ratio of the mark's ring against the first opaque background
 * at or behind the element (its own, or an ancestor's).
 */
function ringContrast(target: Locator): Promise<number> {
  return target.evaluate((el) => {
    const channels = (color: string): number[] => (color.match(/[\d.]+/g) ?? []).map(Number)
    const luminance = ([r, g, b]: number[]): number => {
      const lin = (c: number): number => {
        const s = c / 255
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!)
    }
    const ring = channels(getComputedStyle(el).boxShadow.split(')')[0]!)
    let node: Element | null = el
    let background = [255, 255, 255]
    while (node !== null) {
      const parts = channels(getComputedStyle(node).backgroundColor)
      if (parts.length === 3 || (parts.length === 4 && parts[3] === 1)) {
        background = parts.slice(0, 3)
        break
      }
      node = node.parentElement
    }
    const [hi, lo] = [luminance(ring), luminance(background)].sort((a, b) => b - a)
    return (hi! + 0.05) / (lo! + 0.05)
  })
}

const MAX_TABS_TO_SELECTED_DAY = 60

/**
 * Tabs through the open date picker until the selected day (the one pressed)
 * holds keyboard focus, so `:focus-visible` applies as it does for a keyboard
 * user. Fails if it is not reached within the bound.
 */
async function tabToSelectedDay(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Choose date' })
  const selected = dialog.locator('button[aria-pressed="true"]')
  for (let i = 0; i < MAX_TABS_TO_SELECTED_DAY; i++) {
    if (await selected.evaluate((el) => el === document.activeElement)) return selected
    await page.keyboard.press('Tab')
  }
  throw new Error('the selected day never took keyboard focus')
}

/**
 * The inner focus band's contrast against the day's fill, and whether the day
 * draws inset bands at all. The bands are `inset 0 0 0 1px ring, inset 0 0 0
 * 3px currentColor`; the 3px band is the one painted on the fill.
 */
function focusBands(
  target: Locator,
): Promise<{ readonly inset: boolean; readonly contrast: number }> {
  return target.evaluate((el) => {
    const channels = (color: string): number[] => (color.match(/[\d.]+/g) ?? []).map(Number)
    const luminance = ([r, g, b]: number[]): number => {
      const lin = (c: number): number => {
        const s = c / 255
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!)
    }
    const style = getComputedStyle(el)
    const layers = style.boxShadow.split(/\)\s*,\s*/)
    const inner = layers[layers.length - 1] ?? ''
    const [hi, lo] = [luminance(channels(inner)), luminance(channels(style.backgroundColor))].sort(
      (a, b) => b - a,
    )
    return {
      inset: style.boxShadow.includes('inset'),
      contrast: (hi! + 0.05) / (lo! + 0.05),
    }
  })
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  for (const theme of THEMES) {
    test(`a day picked inside the shown week is marked in Week, in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const today = await openView(page, 'week', theme)
      const target = otherDayThisWeek(today)
      const column = WEEK_PICK_COLUMN
      const headers = dayHeaders(page, 'week')
      await expect(headers).toHaveCount(DAYS_PER_WEEK)
      expect(await marks(headers)).toEqual(Array(DAYS_PER_WEEK).fill(false))

      await pickInPicker(page, target)

      await expect(page).toHaveURL(
        new RegExp(`[?&]view=week&date=${weekUrlDate('week', target)}(&|$)`),
      )
      const expected = Array.from({ length: DAYS_PER_WEEK }, (_, i) => i === column)
      await expect.poll(() => marks(headers)).toEqual(expected)
      await expect(headers.nth(column)).toHaveText(new RegExp(`\\b${Number(target.slice(-2))}$`))
      // The window now runs from the day before the pick.
      const first = addDays(target, WEEK_LEAD_DAYS)
      await expect(headers.first()).toHaveText(new RegExp(`\\b${Number(first.slice(-2))}$`))
      // The body column under it is tinted; its neighbours keep the card.
      const backgrounds = await Promise.all(
        (await dayColumns(page, 'week').all()).map((c) =>
          c.evaluate((el) => getComputedStyle(el).backgroundColor),
        ),
      )
      expect(backgrounds).toHaveLength(DAYS_PER_WEEK)
      const tint = backgrounds[column]
      expect(backgrounds.filter((b) => b === tint)).toHaveLength(1)
      expect(await ringContrast(headers.nth(column))).toBeGreaterThanOrEqual(MIN_NON_TEXT_CONTRAST)
      await expectNoAxeViolations(page)
    })

    test(`a day picked in Month marks its cell, in the ${theme} theme`, async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const today = await openView(page, 'month', theme)
      const target = otherDayThisWeek(today)
      const cells = monthCells(page)
      expect((await marks(cells)).some(Boolean)).toBe(false)

      await pickInPicker(page, target)

      await expect(page).toHaveURL(new RegExp(`[?&]view=month&date=${target}(&|$)`))
      const cell = cells.filter({
        has: page.getByRole('button', { name: monthDayName(target), exact: true }),
      })
      await expect.poll(() => isMarked(cell)).toBe(true)
      expect((await marks(cells)).filter(Boolean)).toHaveLength(1)
      expect(await ringContrast(cell)).toBeGreaterThanOrEqual(MIN_NON_TEXT_CONTRAST)
      await expectNoAxeViolations(page)
    })
  }

  for (const theme of THEMES) {
    test(`keyboard focus on the picker's selected day is visible, in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openView(page, 'week', theme)
      await page.getByRole('button', { name: /^Choose date, / }).click()
      await expect(page.getByRole('dialog', { name: 'Choose date' })).toBeVisible()

      const day = await tabToSelectedDay(page)

      // The selected day is filled, so a ring the colour of that fill (the old
      // `ring-ring` on `bg-primary`) would vanish: the band must read against it.
      await expect(day).toBeFocused()
      const { inset, contrast } = await focusBands(day)
      expect(inset).toBe(true)
      expect(contrast).toBeGreaterThanOrEqual(MIN_NON_TEXT_CONTRAST)
    })
  }

  test('the next move clears the mark', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const today = await openView(page, 'week')
    const headers = dayHeaders(page, 'week')
    await pickInPicker(page, otherDayThisWeek(today))
    await expect.poll(async () => (await marks(headers)).filter(Boolean).length).toBe(1)

    await page.getByRole('button', { name: 'Today', exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`[?&]date=${weekUrlDate('week', today)}(&|$)`))
    await expect.poll(async () => (await marks(headers)).some(Boolean)).toBe(false)

    await pickInPicker(page, otherDayThisWeek(today))
    await expect.poll(async () => (await marks(headers)).filter(Boolean).length).toBe(1)
    await page.keyboard.press('d')
    await expect(viewRegion(page, 'day')).toBeVisible()
    await expect.poll(async () => (await marks(dayHeaders(page, 'day'))).some(Boolean)).toBe(false)
  })
})

test.describe('at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  // 3 days centre on the picked day, so it is the middle column.
  test('a day picked in the title date picker marks the middle 3-day column', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const today = await openView(page, '3day')
    const target = otherDayThisWeek(today)

    await page.getByRole('button', { name: /^Choose date, / }).click()
    await page
      .getByRole('dialog', { name: 'Choose date' })
      .getByRole('button', { name: miniMonthDayName(target), exact: true })
      .click()

    await expect(page.getByRole('dialog', { name: 'Choose date' })).toBeHidden()
    await expect.poll(() => marks(dayHeaders(page, '3day'))).toEqual([false, true, false])
  })
})
