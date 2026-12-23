import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import {
  A11Y_FIXTURE_IDS,
  A11Y_TEMPLATE_NAME,
  seedAccessibilityFixtures,
} from '../support/database'
import { SIGNED_IN_ENABLED } from '../support/e2e-config'

// cybond-specs#11 WP4: the status tones moved from raw palette classes to the
// library's tone-as-text tokens. jsdom/happy-dom compute no contrast, so the
// proof is axe in a real browser, on each touched view, in BOTH themes.
// Events searches for its completed one-off, with Past (where a done one-off lives) open.
const EVENTS_PATH = '/events?q=completed+errand&past=1'
const ROUTES = [
  { path: EVENTS_PATH, ready: 'E2E completed errand' },
  { path: '/reflections', ready: 'Planning the week' },
  { path: `/chat/${A11Y_FIXTURE_IDS.general}`, ready: 'Reflections' },
  { path: '/tokens', ready: 'Cy chat' },
  { path: '/settings', ready: 'Show intro animation' },
  { path: '/me', ready: 'Sign out' },
  // The daily check-in's own page (#804).
  { path: '/check-in', ready: 'Save check-in' },
  // Templates (#828): the seeded user's one template.
  { path: '/templates', ready: A11Y_TEMPLATE_NAME },
] as const
const THEMES = ['light', 'dark'] as const
// A first visit to a route the setup does not warm compiles it on the dev server.
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Tall enough that the habit dialog's sticky footer never covers the day pills.
const TALL_VIEWPORT = { width: 1280, height: 1100 }
const PILL_PX = 32
// The phone shell (tab bar, no sidebar) is its own layout: one sweep per
// reshaped route at 375 px, in both themes.
const PHONE_VIEWPORT = { width: 375, height: 812 }
// The widest layout the Templates page is checked at (#828).
const WIDE_VIEWPORT = { width: 1440, height: 900 }
const PHONE_ROUTES = [
  // Below md the sleep switch lives in the header's view menu (cybond-specs#18).
  { path: '/calendar', ready: 'Today' },
  { path: EVENTS_PATH, ready: 'E2E completed errand' },
  { path: '/friends', ready: 'Add friend' },
  { path: '/me', ready: 'Sign out' },
  { path: '/reflections', ready: 'Planning the week' },
  { path: `/chat/${A11Y_FIXTURE_IDS.general}`, ready: 'Reflections' },
  // #804: pages of their own, reached from the sidebar and Me.
  { path: '/check-in', ready: 'Save check-in' },
  { path: '/settings', ready: 'Show intro animation' },
  { path: '/templates', ready: A11Y_TEMPLATE_NAME },
] as const

// Signed out (no E2E_PG_URL) the fixture skips every test; there is no database to seed.
test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedAccessibilityFixtures()
})

for (const theme of THEMES) {
  for (const { path, ready } of ROUTES) {
    test(`${path} has no WCAG AA axe violations, contrast included, in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      // Seed the theme explicitly for both sides; never rely on the app default.
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto(path)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(page.getByText(ready, { exact: true }).first()).toBeVisible()
      // Retried briefly: an element still mid reveal-fade reads as low contrast
      // (seen once on the old /habits); a real violation persists and fails.
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }

  for (const { path, ready } of PHONE_ROUTES) {
    test(`${path} has no WCAG AA axe violations at 375px in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.setViewportSize(PHONE_VIEWPORT)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto(path)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(page.getByText(ready, { exact: true }).first()).toBeVisible()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }

  // The save bar and its "Settings saved." toast only exist around a save:
  // the old inline confirmation was emerald-400 text, 1.8:1 on the light card.
  // The bar is checked while it shows, the toast after the save.
  test(`/settings save bar and "Settings saved." meet WCAG AA contrast in the ${theme} theme`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto('/settings')
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    const bio = page.getByLabel('Bio')
    const save = page.getByRole('group', { name: 'Unsaved changes' }).getByRole('button', {
      name: 'Save',
    })
    // Retried: a fill before hydration is overwritten by the client render.
    await expect(async () => {
      await bio.fill(`Bio for the ${theme} contrast check`)
      await expect(save).toBeEnabled({ timeout: 1_000 })
    }).toPass()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
    await save.click()
    await expect(page.getByText('Settings saved.')).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}

// The two library pieces no route sweep sees at rest: a destructive confirm and
// the copy button's announced result.
for (const theme of THEMES) {
  test(`the delete confirm on /reflections has no WCAG AA axe violations in the ${theme} theme`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto('/reflections')
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    const opener = page.getByRole('button', { name: 'Delete conversation: Planning the week' })
    const dialog = page.getByRole('alertdialog', { name: 'Delete this conversation?' })
    // A press before hydration does nothing.
    await expect(async () => {
      await opener.click()
      await expect(dialog).toBeVisible({ timeout: 2_000 })
    }).toPass()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(opener).toBeFocused()
  })

  test(`/me with "Copied" showing has no WCAG AA axe violations in the ${theme} theme`, async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL })
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto('/me')
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    // The result shows for two seconds, so press again until axe has read it in time.
    await expect(async () => {
      await page.getByRole('button', { name: 'Copy link' }).click()
      const result = page.getByRole('status').filter({ hasText: 'Copied' })
      await expect(result).toBeVisible({ timeout: 1_000 })
      expect(await axeViolations(page)).toEqual([])
      await expect(result).toBeVisible({ timeout: 1 })
    }).toPass()
  })
}

// #828: the Templates page at 1440 px, then its create dialog (fields, colour
// swatches and the details editor) open over it, in both themes.
for (const theme of THEMES) {
  test(`/templates at 1440px and its open New template dialog have no WCAG AA axe violations in the ${theme} theme`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize(WIDE_VIEWPORT)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto('/templates')
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    await expect(page.getByText(A11Y_TEMPLATE_NAME, { exact: true })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
    const dialog = page.getByRole('dialog', { name: 'New template' })
    // Retried: a press before hydration opens nothing.
    await expect(async () => {
      if (!(await dialog.isVisible())) {
        await page.getByRole('button', { name: 'New template' }).click({ timeout: 2_000 })
      }
      await expect(dialog).toBeVisible({ timeout: 2_000 })
    }).toPass()
    await dialog.getByRole('button', { name: 'Add checklist' }).click()
    await expect(dialog.getByRole('textbox', { name: 'Checklist 1 label' })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}

// cybond-specs#12 put Cy's avatar in the chat popup header, the fab and the
// /chat page header and assistant rows: both surfaces, both themes.
for (const theme of THEMES) {
  test(`the open Cy popup has no WCAG AA axe violations in the ${theme} theme`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto('/events')
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    await page.getByRole('button', { name: 'Open Cy' }).click()
    const panel = page.getByRole('dialog', { name: 'Cy assistant' })
    // The composer mounts once the latest conversation has loaded.
    await expect(panel.getByRole('textbox', { name: 'Message Cy' })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })

  test(`a /chat conversation has no WCAG AA axe violations in the ${theme} theme`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto(`/chat/${A11Y_FIXTURE_IDS.general}`)
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    await expect(page.getByRole('heading', { level: 1, name: 'Planning the week' })).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Message Cy' })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}

// The weekday pills stay 32px circles; a centred 40px ::after takes the
// pointer 4px past each edge, and the 8px gap means neighbours never overlap:
// 3px left of Monday is Monday, 5px left is Sunday's overhang.
test('the Repeat day pills take a tap up to 4px outside their circle', async ({ page }) => {
  await page.setViewportSize(TALL_VIEWPORT)
  await page.goto('/events')
  await page.getByRole('button', { name: 'New habit' }).click()
  const monday = page.getByRole('group', { name: 'Repeat days' }).getByRole('button', {
    name: 'Monday',
  })
  await monday.scrollIntoViewIfNeeded()
  const box = await monday.boundingBox()
  if (box === null) throw new Error('Monday pill has no box')
  expect(box.width).toBe(PILL_PX)
  const labelAt = (dx: number): Promise<string | null | undefined> =>
    page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label'),
      { x: box.x + dx, y: box.y + box.height / 2 },
    )
  expect(await labelAt(-3)).toBe('Monday')
  expect(await labelAt(PILL_PX + 3)).toBe('Monday')
  expect(await labelAt(-5)).toBe('Sunday')
})
