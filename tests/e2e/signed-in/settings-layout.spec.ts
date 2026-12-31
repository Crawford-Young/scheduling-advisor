import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { settle } from '../support/settle'

// Settings at phone width (company-ops#31 layout track): flat sections of
// 48px rows, one Save in a bar pinned to the bottom of the scroller, and
// per-day hours in their own section with 44px targets. Nothing here saves: the specs share one
// database, so every change is discarded.
const PHONE_VIEWPORT = { width: 375, height: 812 }
// A phone held sideways, where the bar must stay in sight.
const SIDEWAYS_VIEWPORT = { width: 844, height: 340 }
// Under 18rem tall (400% zoom), where a stuck bar would cover most of the page.
const ZOOMED_VIEWPORT = { width: 320, height: 256 }
const LARGE_TEXT_VIEWPORT = { width: 390, height: 844 }
const MIN_TOUCH_TARGET_PX = 44
// Each hydration probe waits this long for the bar before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000
// Sub-pixel rounding between two bounding boxes.
const EPSILON_PX = 1
// More than the page's controls, so a walk that never arrives still ends.
const MAX_TAB_PRESSES = 60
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
// 2.65 screens (2.55 without it), +~60px for one row with a description line. Headroom of about 4%.
// Delete account joined last, measured in CI 2026-12-24 at 375x812: 2.86 screens, for its
// heading and one row with a description line and a 44px button. Headroom of about 4%.
// Site blocking joined before Connected apps (#841), measured locally 2026-12-29 at 375x812:
// 3.11 screens (2.86 at the last CI measure), for its heading, two-line description and one
// 44px row with the empty line and Add site. Headroom of about 4%.
const MAX_SCREENS = 3.24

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

test('the pristine page fits in about a screen and a half, with no save bar', async ({ page }) => {
  await expect(saveBar(page)).toHaveCount(0)
  // Polled: the sections' reveal starts translated, which adds scrollable
  // overflow until it settles.
  await expect
    .poll(() => page.locator('main').evaluate((main) => main.scrollHeight / main.clientHeight))
    .toBeLessThanOrEqual(MAX_SCREENS)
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

test('the save bar scrolls with the page only in a very short window', async ({ page }) => {
  await addDayAfterHydration(page, 'Wednesday')
  await page.setViewportSize(SIDEWAYS_VIEWPORT)
  await expect(saveBar(page)).toHaveCSS('position', 'sticky')
  await page.setViewportSize(ZOOMED_VIEWPORT)
  await expect(saveBar(page)).toHaveCSS('position', 'static')
  await saveBar(page).getByRole('button', { name: 'Discard' }).click()
})

for (const [name, fontPx] of [
  ['normal', 16],
  ['200%', 32],
] as const) {
  test(`a control reached by Tab is never under the save bar at ${name} text`, async ({ page }) => {
    await page.setViewportSize(LARGE_TEXT_VIEWPORT)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: fontPx, fixed: fontPx } })
    await addDayAfterHydration(page, 'Wednesday')
    await expect(saveBar(page).getByRole('button', { name: 'Discard' })).toBeInViewport({
      ratio: 1,
    })
    const last = page.getByRole('button', { name: 'Delete account' })
    await page.getByRole('textbox', { name: 'Name', exact: true }).focus()
    for (const key of ['Tab', 'Shift+Tab']) {
      const end = key === 'Tab' ? last : page.getByRole('textbox', { name: 'Name', exact: true })
      for (let press = 0; press < MAX_TAB_PRESSES; press += 1) {
        await page.keyboard.press(key)
        // Polled: the scroller scrolls smoothly.
        await expect
          .poll(() =>
            saveBar(page).evaluate((bar) => {
              const focused = document.activeElement as HTMLElement
              if (focused.closest('[data-settings-form]') === null || bar.contains(focused))
                return 0
              return focused.getBoundingClientRect().bottom - bar.getBoundingClientRect().top
            }),
          )
          .toBeLessThanOrEqual(EPSILON_PX)
        if (await end.evaluate((el) => el === document.activeElement)) break
      }
      await expect(end).toBeFocused()
    }
    await saveBar(page).getByRole('button', { name: 'Discard' }).click()
  })
}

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
