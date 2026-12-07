import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'

// Settings at phone width (company-ops#31 layout track): flat sections of
// 48px rows, one Save in a bar pinned to the bottom of the scroller, and
// per-day hours as 44px weekday pills. Nothing here saves: the specs share one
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
const MAX_SCREENS = 1.75

test.use({ viewport: PHONE_VIEWPORT })

function saveBar(page: Page): Locator {
  return page.getByRole('group', { name: 'Unsaved changes' })
}

function pill(page: Page, day: string): Locator {
  return page.getByRole('group', { name: 'Different hours on' }).getByRole('button', { name: day })
}

/**
 * Presses a weekday pill until the save bar appears: a press before hydration
 * does nothing, so the first bar is also the hydration proof.
 */
async function pressDayAfterHydration(page: Page, day: string): Promise<void> {
  await expect(async () => {
    if ((await pill(page, day).getAttribute('aria-pressed')) !== 'true') {
      await pill(page, day).click()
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

test('every weekday pill is at least a 44px touch target both ways', async ({ page }) => {
  const pills = page.getByRole('group', { name: 'Different hours on' }).getByRole('button')
  await expect(pills).toHaveCount(7)
  for (const box of await pills.evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect),
  )) {
    expect(box.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX)
    expect(box.width).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX)
  }
})

test('a change shows the bar pinned to the bottom of the scroller; Discard hides it', async ({
  page,
}) => {
  await pressDayAfterHydration(page, 'Wednesday')
  const main = await page.locator('main').boundingBox()
  const bar = await saveBar(page).boundingBox()
  expect(main).not.toBeNull()
  expect(bar).not.toBeNull()
  const mainBottom = main!.y + main!.height
  expect(Math.abs(bar!.y + bar!.height - mainBottom)).toBeLessThanOrEqual(EPSILON_PX)
  expect(bar!.y).toBeLessThan(mainBottom)

  await saveBar(page).getByRole('button', { name: 'Discard' }).click()
  await expect(saveBar(page)).toHaveCount(0)
  await expect(pill(page, 'Wednesday')).toHaveAttribute('aria-pressed', 'false')
})

test('nothing in Calendar runs past its right edge with a day open for editing', async ({
  page,
}) => {
  await pressDayAfterHydration(page, 'Wednesday')
  await page.getByRole('button', { name: /^Wednesday,/ }).click()
  const popover = page.getByRole('dialog', { name: 'Wednesday' })
  await expect(popover).toBeVisible()

  const overflow = await page.locator('#calendar').evaluate((section, epsilon) => {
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
    await expect(page).toHaveURL(new RegExp(`/settings#${hash}$`))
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
