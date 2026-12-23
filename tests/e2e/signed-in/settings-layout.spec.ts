import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { integrationRow } from '../support/integrations'
import { settle } from '../support/settle'

// Settings at phone width (company-ops#31 layout track): flat sections of
// 48px rows, one Save in a bar pinned to the bottom of the scroller, and
// per-day hours in their own section with 44px targets. Nothing here saves: the specs share one
// database, so every change is discarded.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const MIN_TOUCH_TARGET_PX = 44
// Each hydration probe waits this long for the bar before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000
// Sub-pixel rounding between two bounding boxes.
const EPSILON_PX = 1
// The pristine page fits within this many screens of the scroller. Measured
// 2026-12-06 at 375x812: 1246px of a 764px scroller (1.63; the card layout was
// 2559px, 3.35), with the phone sidebar rail and the fab's 64px clearance.
// Day overrides became its own section (cybond-specs#28): 1408px (1.84) in CI,
// +162px for its heading, explanation and Add row. Headroom of about 3%.
// Birth year joined Profile (cybond-specs#34), measured 2026-12-07 at 375x812:
// 1382px of a 700px scroller (1.97; 1.80 without it), +120px for its label,
// field and two-line privacy note. No horizontal overflow. Headroom of about 4%.
// Weight and distance unit rows joined Profile (cybond-specs#39), measured
// 2026-12-08 at 375x812: 2.16 screens (1.97 without them), two 48px rows in
// their own list below the fields. Headroom of about 4%.
// Connected apps joined after Integrations (cybond-specs#37), measured in CI
// 2026-12-10 at 375x812: 2.31 screens (2.16 without it), +~110px for its
// heading, one-line description and "No apps are connected." Headroom of about 4%.
// My templates joined before Integrations (cybond-specs#31), measured 2026-12-10 at
// 375x812: 2.55 screens (2.31 at the last CI measure), +~119px for its heading, description and
// empty line. Headroom of about 4%.
// Time zone row joined Calendar (#362), measured 2026-12-10 at 375x812 with My templates:
// 2.65 screens (2.55 without it), +~60px for one row with a description line.
// The whole page measured again 2026-12-23 at 375x812: 2.73 screens. Headroom of about 4%.
const MAX_SCREENS = 2.84
// Outlook Calendar joined Integrations only where Outlook is on, as it is against the fake
// Microsoft (cybond-specs#62), measured 2026-12-23 at 375x812: 2.84 screens (2.73 without it),
// +74px for one row with a two-line description. Headroom of about 4%.
const MAX_SCREENS_WITH_OUTLOOK = 2.95

test.use({ viewport: PHONE_VIEWPORT })

function saveBar(page: Page): Locator {
  return page.getByRole('group', { name: 'Unsaved changes' })
}

function overrides(page: Page): Locator {
  return page.getByRole('list', { name: 'Day overrides' })
}

/**
 * Adds a day override until the save bar appears: a pick before hydration
 * does nothing, so the first bar is also the hydration proof.
 */
async function addDayAfterHydration(page: Page, day: string): Promise<void> {
  await expect(async () => {
    if ((await overrides(page).getByText(day, { exact: true }).count()) === 0) {
      await page.getByRole('combobox', { name: 'Add a day' }).click()
      await page.getByRole('option', { name: day }).click({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
    }
    await expect(saveBar(page)).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
}

test.beforeEach(async ({ page }) => {
  await page.goto('/settings')
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
})

/**
 * How many screens the page takes. A screen is the scroller plus the quote line
 * above it (cybond-specs#35), which shortens the scroller, not the page.
 */
function screens(page: Page): Promise<number> {
  return page.locator('main').evaluate((main) => {
    const quoteLine = document.querySelector('[data-quote-line]')
    const screen = main.clientHeight + (quoteLine?.getBoundingClientRect().height ?? 0)
    return main.scrollHeight / screen
  })
}

test('the pristine page fits its bound, with and without the Outlook row, with no save bar', async ({
  page,
}) => {
  await expect(saveBar(page)).toHaveCount(0)
  // Polled: the sections' reveal starts translated, which adds scrollable
  // overflow until it settles.
  const outlook = integrationRow(page.locator('#integrations'), 'Outlook Calendar')
  await expect(outlook).toHaveCount(1)
  await expect.poll(() => screens(page)).toBeLessThanOrEqual(MAX_SCREENS_WITH_OUTLOOK)
  // Off, as shipped, the page is the same without that one row, so the bound it
  // shipped with still holds.
  await outlook.evaluate((row) => row.remove())
  await expect.poll(() => screens(page)).toBeLessThanOrEqual(MAX_SCREENS)
})

test('Add a day, Clear and Clear all are at least 44px touch targets both ways', async ({
  page,
}) => {
  await addDayAfterHydration(page, 'Wednesday')
  const targets = page
    .locator('#day-overrides')
    .getByRole('button', { name: /^Clear / })
    .or(page.getByRole('combobox', { name: 'Add a day' }))
  await expect(targets).toHaveCount(3)
  for (const box of await targets.evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect),
  )) {
    expect(box.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX)
    expect(box.width).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX)
  }
})

test('a change shows the bar pinned to the bottom of the scroller; Discard hides it', async ({
  page,
}) => {
  await addDayAfterHydration(page, 'Wednesday')
  const main = await page.locator('main').boundingBox()
  const bar = await saveBar(page).boundingBox()
  expect(main).not.toBeNull()
  expect(bar).not.toBeNull()
  const mainBottom = main!.y + main!.height
  expect(Math.abs(bar!.y + bar!.height - mainBottom)).toBeLessThanOrEqual(EPSILON_PX)
  expect(bar!.y).toBeLessThan(mainBottom)

  await saveBar(page).getByRole('button', { name: 'Discard' }).click()
  await expect(saveBar(page)).toHaveCount(0)
  await expect(overrides(page)).toHaveCount(0)
})

test('nothing in Day overrides runs past its right edge with a day open for editing', async ({
  page,
}) => {
  await addDayAfterHydration(page, 'Wednesday')
  await page.getByRole('button', { name: /^Wednesday,/ }).click()
  const popover = page.getByRole('dialog', { name: 'Wednesday' })
  await expect(popover).toBeVisible()

  const overflow = await page.locator('#day-overrides').evaluate((section, epsilon) => {
    const edge = section.getBoundingClientRect().right
    return Array.from(section.querySelectorAll('*'))
      .filter((el) => el.getBoundingClientRect().right > edge + epsilon)
      .map((el) => el.outerHTML.slice(0, 120))
  }, EPSILON_PX)
  expect(overflow).toEqual([])
  const popoverBox = await popover.boundingBox()
  expect(popoverBox!.x).toBeGreaterThanOrEqual(0)
  expect(popoverBox!.x + popoverBox!.width).toBeLessThanOrEqual(PHONE_VIEWPORT.width)

  await page.keyboard.press('Escape')
  await saveBar(page).getByRole('button', { name: 'Discard' }).click()
  await expect(saveBar(page)).toHaveCount(0)
})

// cybond-specs#23: the Integrations link on /me opened the top of Settings. A soft
// navigation renders loading.tsx first and Next drops the hash, so ScrollToHash
// does the scroll. Both links are followed as real soft navigations, then the
// reveal (an 8px rise) is allowed to settle before the heading's place is checked.
const SETTLE_SAMPLES = 3

async function settledTop(page: Page, id: string): Promise<number> {
  const heading = page.locator(`#${id}-heading`)
  let last = Number.NaN
  let stable = 0
  await expect(async () => {
    const y = (await heading.boundingBox())?.y ?? Number.NaN
    stable = Math.abs(y - last) < 0.5 ? stable + 1 : 0
    last = y
    expect(stable).toBeGreaterThanOrEqual(SETTLE_SAMPLES)
  }).toPass()
  return last
}

for (const [link, hash] of [
  ['Integrations', 'integrations'],
  ['Edit profile', 'profile'],
] as const) {
  test(`following "${link}" from /me brings /settings#${hash} into view`, async ({ page }) => {
    await page.goto('/me')
    await page.getByRole('link', { name: link, exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/settings\\?from=me#${hash}$`))
    // The sections are StaggerReveal items: wait for the heading to mount (the
    // route's loading skeleton can still be up at the URL change), then for the rise.
    await expect(page.locator(`#${hash}-heading`)).toBeVisible()
    await settle(page)
    const top = await settledTop(page, hash)
    const main = await page.locator('main').boundingBox()
    expect(main).not.toBeNull()
    expect(top).toBeGreaterThanOrEqual(main!.y - EPSILON_PX)
    expect(top).toBeLessThan(main!.y + main!.height)
    if (hash === 'integrations') {
      // The last section only reaches the top of a scroller that actually scrolled.
      const scrolled = await page.locator('main').evaluate((el) => el.scrollTop)
      expect(scrolled).toBeGreaterThan(0)
    }
  })
}
