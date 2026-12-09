import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { PROFILE_FIXTURE_USER, seedProfileFixtures } from '../support/database'
import { SEEDED_USER, SIGNED_IN_ENABLED } from '../support/e2e-config'

// company-ops#31 track 1b, area 4: the profile week page at phone and
// desktop width. happy-dom does no layout, so the boxes are measured here.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const MIN_TAP_TARGET_PX = 44
// The shell's 16px phone gutters leave 343px of content width at 375.
const PHONE_CONTENT_WIDTH_PX = 343
const EDGE_TOLERANCE_PX = 1
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000

const OTHER_PROFILE = `/u/${PROFILE_FIXTURE_USER.username}`
const OWN_PROFILE = `/u/${SEEDED_USER.username}`

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedProfileFixtures()
})

async function openProfile(page: Page, path: string, heading: string): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
  // The calendar mounts on the client only (ClientWeekCalendar); its nav bar
  // means hydration is done and the real grid is laid out.
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible()
}

test.describe('at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  for (const [path, heading] of [
    [OTHER_PROFILE, PROFILE_FIXTURE_USER.name],
    [OWN_PROFILE, SEEDED_USER.name],
  ] as const) {
    test(`${path}: no horizontal page overflow`, async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openProfile(page, path, heading)
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }))
      expect(scrollWidth).toBeLessThanOrEqual(innerWidth)
      const mainOverflow = await page
        .locator('main')
        .evaluate((el) => el.scrollWidth - el.clientWidth)
      expect(mainOverflow).toBeLessThanOrEqual(0)
    })
  }

  test('the friend action spans the content width, 44px tall, under the identity', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openProfile(page, OTHER_PROFILE, PROFILE_FIXTURE_USER.name)
    const button = await page.getByRole('button', { name: 'Add friend' }).boundingBox()
    const memberSince = await page.getByText(/^Member since /).boundingBox()
    // Sub-pixel layout reads 44px as 43.99998.
    expect(button?.height ?? 0).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX - EDGE_TOLERANCE_PX)
    expect(button?.width ?? 0).toBeGreaterThanOrEqual(PHONE_CONTENT_WIDTH_PX - EDGE_TOLERANCE_PX)
    expect(button?.y ?? 0).toBeGreaterThan((memberSince?.y ?? 0) + (memberSince?.height ?? 0))
  })

  test('the bio uses the full content width instead of a column beside the avatar', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openProfile(page, OTHER_PROFILE, PROFILE_FIXTURE_USER.name)
    const bio = await page.getByTestId('profile-bio').boundingBox()
    const heading = await page.getByRole('heading', { level: 1 }).boundingBox()
    // Starts at the gutter, left of where the name starts beside the avatar.
    expect(bio?.x ?? 0).toBeLessThan(heading?.x ?? 0)
  })

  for (const theme of THEMES) {
    test(`${OTHER_PROFILE} has no WCAG AA axe violations in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await openProfile(page, OTHER_PROFILE, PROFILE_FIXTURE_USER.name)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      // Retried briefly: an element still mid reveal-fade reads as low contrast.
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('the friend action sits beside the name, top-aligned with the avatar', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openProfile(page, OTHER_PROFILE, PROFILE_FIXTURE_USER.name)
    const button = await page.getByRole('button', { name: 'Add friend' }).boundingBox()
    const bio = await page.getByTestId('profile-bio').boundingBox()
    expect(button?.y ?? 0).toBeLessThan(bio?.y ?? 0)
  })

  test('the grid opens on the hours the week uses: the shared event is in view', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openProfile(page, OTHER_PROFILE, PROFILE_FIXTURE_USER.name)
    await expect(page.getByText('E2E public run').first()).toBeInViewport()
    // The private row never reaches the page.
    await expect(page.getByText('E2E private appointment')).toHaveCount(0)
  })

  for (const theme of THEMES) {
    test(`${OTHER_PROFILE} has no WCAG AA axe violations in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await openProfile(page, OTHER_PROFILE, PROFILE_FIXTURE_USER.name)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})
