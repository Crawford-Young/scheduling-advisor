import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { SEEDED_SESSION_EVENT_ID, SEEDED_SESSION_EVENT_TITLE } from '../support/e2e-config'

// The session page (layout track, company-ops#31): one exercise list whose
// rows open their details inline on phones and in a second column from lg,
// with Start session and Save check-in in a sticky bar the Cy fab lifts above.
const SESSION_PATH = `/sessions/${SEEDED_SESSION_EVENT_ID}`
const PHONE = { width: 375, height: 812 }
const DESKTOP = { width: 1280, height: 800 }
const THEMES = ['light', 'dark'] as const
const SETTLE_TIMEOUT_MS = 10_000
const BAR_HEIGHT_VAR = '--sticky-action-bar-height'

interface Box {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
}

/**
 * Opens the session and resolves once it is hydrated: the action bar publishes
 * its height on <html> from an effect, so the fab's lift is in place too.
 */
async function openSession(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
  // Seed the theme explicitly for both sides; never rely on the app default.
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto(SESSION_PATH)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(
    page.getByRole('heading', { level: 1, name: SEEDED_SESSION_EVENT_TITLE }),
  ).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(
        (name) => getComputedStyle(document.documentElement).getPropertyValue(name),
        BAR_HEIGHT_VAR,
      ),
    )
    .not.toBe('')
}

async function boxOf(page: Page, selector: string): Promise<Box> {
  return page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }
  })
}

/** The accessible name of the button under the centre of the named button, as hit-tested. */
async function buttonAtCentreOf(page: Page, name: string): Promise<string | null> {
  const button = page.getByRole('button', { name, exact: true })
  const box = await button.boundingBox()
  if (box === null) throw new Error(`${name} has no box`)
  return page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.textContent?.trim() ?? null,
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  )
}

const TAB_BAR_HEIGHT_PX = 64

test('at 1280px the Cy fab covers neither Start session nor Save check-in', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await openSession(page)
  const bar = page.getByRole('group', { name: 'Session actions' })
  await expect(bar).toBeVisible()
  expect(await buttonAtCentreOf(page, 'Start session')).toBe('Start session')
  expect(await buttonAtCentreOf(page, 'Save check-in')).toBe('Save check-in')
  // The fab rests above the bar, never across it.
  const fab = await boxOf(page, '[data-testid="chat-fab-wrapper"] button')
  const barBox = await boxOf(page, '[role="group"][aria-label="Session actions"]')
  expect(fab.bottom).toBeLessThanOrEqual(barBox.top)
})

test('at 375px the fab is hidden and the bar sits above the tab bar', async ({ page }) => {
  await page.setViewportSize(PHONE)
  await openSession(page)
  await expect(page.getByRole('group', { name: 'Session actions' })).toBeVisible()
  await expect(page.locator('[data-testid="chat-fab-wrapper"]')).toBeHidden()
  expect(await buttonAtCentreOf(page, 'Start session')).toBe('Start session')
  expect(await buttonAtCentreOf(page, 'Save check-in')).toBe('Save check-in')
  const tabBar = await boxOf(page, 'nav[aria-label="Main"]')
  // The bar's 1px top border makes it 65px tall, so allow a pixel either way.
  expect(Math.abs(tabBar.top - (PHONE.height - TAB_BAR_HEIGHT_PX))).toBeLessThanOrEqual(1)
  // The bar rides the page's reveal animation, so wait for it to settle above the tab bar.
  await expect
    .poll(async () => (await boxOf(page, '[role="group"][aria-label="Session actions"]')).bottom)
    .toBeLessThanOrEqual(tabBar.top + 1)
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(PHONE.width)
})

test('a phone opens one row at a time, inline, and the bar sticks to the bottom of main', async ({
  page,
}) => {
  await page.setViewportSize(PHONE)
  await openSession(page)
  const list = page.getByRole('list', { name: 'Plan items' })
  await page.getByRole('button', { name: 'Details, Push-up' }).click()
  const pushUp = page.getByRole('group', { name: 'Details, Push-up' })
  await expect(list.getByRole('group', { name: 'Details, Push-up' })).toBeVisible()
  await expect(pushUp.getByLabel('Set 1')).toBeVisible()
  await page.getByRole('button', { name: 'Details, Goblet squat' }).click()
  await expect(pushUp).toHaveCount(0)
  // The plan is taller than the phone, so the bar sits on main's bottom edge (above the tab bar).
  const barBox = await boxOf(page, '[role="group"][aria-label="Session actions"]')
  const mainBox = await boxOf(page, 'main')
  expect(Math.round(barBox.bottom)).toBe(Math.round(mainBox.bottom))
})

// StaggerReveal wraps the page in transformed motion.divs (an 8px rise). A transform
// makes a fixed descendant's containing block, but not a sticky one's: the bar must
// stay on main's bottom edge (within the rise) from its first painted frame.
const STAGGER_RISE_PX = 8

test('the bar sits on the bottom edge of main while the reveal animation runs', async ({
  page,
}) => {
  await page.setViewportSize(PHONE)
  await page.addInitScript(() => {
    const samples: number[] = []
    Object.assign(window, { barBottoms: samples })
    const sample = (): void => {
      const bar = document.querySelector('[role="group"][aria-label="Session actions"]')
      if (bar !== null) samples.push(bar.getBoundingClientRect().bottom)
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
  await openSession(page)
  await page.waitForTimeout(SETTLE_TIMEOUT_MS / 10)
  const mainBottom = Math.round((await boxOf(page, 'main')).bottom)
  const raw = await page.evaluate(() => (window as unknown as { barBottoms: number[] }).barBottoms)
  // A zero rect is the frame before the stylesheet laid the bar out.
  const samples = raw.filter((bottom) => bottom > 0)
  expect(samples.length).toBeGreaterThan(0)
  for (const bottom of samples) {
    expect(bottom).toBeGreaterThanOrEqual(mainBottom - 1)
    expect(bottom).toBeLessThanOrEqual(mainBottom + STAGGER_RISE_PX + 1)
  }
  expect(Math.round(samples.at(-1) ?? 0)).toBe(mainBottom)
})

test('from lg the first row with details shows in a column beside the list', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await openSession(page)
  const column = page.getByRole('group', { name: 'Details, Brisk walk' })
  await expect(column).toBeVisible()
  await expect(page.getByRole('list', { name: 'Plan items' }).locator(column)).toHaveCount(0)
})

// A short desktop window stands in for a long plan: the lower rows sit below
// the fold. Tall enough for the details column to fit between main's top and
// the bar's fab clearance; at 480 it is clipped under the topbar.
const SHORT_DESKTOP = { width: 1280, height: 640 }

test('from lg a lower row opens its details in view, beside the list', async ({ page }) => {
  await page.setViewportSize(SHORT_DESKTOP)
  await openSession(page)
  const button = page.getByRole('button', { name: 'Details, Finisher' })
  const barBox = await boxOf(page, '[role="group"][aria-label="Session actions"]')
  // The row starts below the fold, so opening it proves the column follows.
  expect(await button.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThan(barBox.top)
  await button.scrollIntoViewIfNeeded()
  await button.click()
  const column = page.getByRole('group', { name: 'Details, Finisher' })
  await expect(column).toBeVisible()
  const box = await boxOf(page, '[role="group"][aria-label="Details, Finisher"]')
  // In view means inside main's box (under the topbar) and above the bar.
  const main = await boxOf(page, 'main')
  expect(box.top).toBeGreaterThanOrEqual(main.top)
  expect(box.bottom).toBeLessThanOrEqual(barBox.top)
})

test('a timer opened on a lower row scrolls clear of the sticky bar', async ({ page }) => {
  await page.setViewportSize(PHONE)
  await openSession(page)
  await page.getByRole('button', { name: 'Start timer, Finisher' }).click()
  const panel = page.getByRole('group', { name: 'Timer, Finisher' })
  await expect(panel).toBeVisible()
  await expect
    .poll(async () => {
      const box = await boxOf(page, '[aria-label="Timer, Finisher"]')
      const barBox = await boxOf(page, '[role="group"][aria-label="Session actions"]')
      return box.bottom <= barBox.top + 1
    })
    .toBe(true)
})

for (const theme of THEMES) {
  for (const viewport of [PHONE, DESKTOP]) {
    test(`${SESSION_PATH} has no WCAG AA axe violations at ${viewport.width}px with a row open, in the ${theme} theme`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      await openSession(page, theme)
      await page.getByRole('button', { name: 'Details, Push-up' }).click()
      await expect(page.getByRole('group', { name: 'Details, Push-up' })).toBeVisible()
      // Retried briefly: an element still mid reveal-fade reads as low contrast.
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }

  test(`the check-in error in the action bar meets WCAG AA in the ${theme} theme`, async ({
    page,
  }) => {
    await page.setViewportSize(PHONE)
    await openSession(page, theme)
    await page.getByRole('button', { name: 'Details, Push-up' }).click()
    await page.getByRole('group', { name: 'Details, Push-up' }).getByLabel('Set 1').fill('')
    await page.getByRole('button', { name: 'Save check-in' }).click()
    // Scoped to the bar: Next's route announcer is a second, empty alert.
    await expect(
      page.getByRole('group', { name: 'Session actions' }).getByRole('alert'),
    ).not.toBeEmpty()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}
