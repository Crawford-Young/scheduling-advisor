import { test, expect } from '../support/signed-in'
import { PROFILE_FIXTURE_USER, seedProfileFixtures } from '../support/database'
import { SIGNED_IN_ENABLED } from '../support/e2e-config'
import { openAfterFirstLoad } from '../support/first-load'

// #151: the read-only week view on /u/[username] against the real database. The
// seeded profile has a public, a busy and a private event on the seeded day, so
// the page must show the first two (the busy one as "Busy"), never the third,
// and stepping to another week must refetch: the grid and its events move together.
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const PROFILE = `/u/${PROFILE_FIXTURE_USER.username}`
const PUBLIC_TITLE = 'E2E public run'
const BUSY_TITLE = 'E2E busy meeting'
const PRIVATE_TITLE = 'E2E private appointment'
const EMPTY_WEEK_TITLE = 'Nothing shared this week'
const WEEK_PARAM = /[?&]week=\d{4}-\d{2}-\d{2}(?:&|$)/

test.use({ viewport: DESKTOP_VIEWPORT })

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedProfileFixtures()
})

test('shows what the viewer may see this week, and moves with the week arrows', async ({
  page,
}) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await openAfterFirstLoad(page, PROFILE)
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible()

  // The public row shows in full, the busy one only as "Busy", the private one never.
  await expect(page.getByText(PUBLIC_TITLE).first()).toBeVisible()
  await expect(page.getByText('Busy', { exact: true }).first()).toBeVisible()
  await expect(page.getByText(BUSY_TITLE)).toHaveCount(0)
  await expect(page.getByText(PRIVATE_TITLE)).toHaveCount(0)
  await expect(page.getByText(EMPTY_WEEK_TITLE)).toHaveCount(0)

  // Next week carries no shared events: the URL, the grid and the empty note all follow.
  await page.getByRole('button', { name: 'Next week', exact: true }).click()
  await expect(page).toHaveURL(WEEK_PARAM, { timeout: SETTLE_TIMEOUT_MS })
  await expect(page.getByText(EMPTY_WEEK_TITLE)).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await expect(page.getByText(PUBLIC_TITLE)).toHaveCount(0)

  // Back to this week: the events return.
  await page.getByRole('button', { name: 'Previous week', exact: true }).click()
  await expect(page.getByText(PUBLIC_TITLE).first()).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await expect(page.getByText(EMPTY_WEEK_TITLE)).toHaveCount(0)
  await expect(page.getByText(PRIVATE_TITLE)).toHaveCount(0)
})
