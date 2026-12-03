import { test, expect } from '../support/signed-in'
import { SEEDED_TODAY_EVENT_TITLE } from '../support/e2e-config'
import { seededNoon } from '../support/database'

const DESKTOP_VIEWPORT = { width: 1440, height: 1000 }

test.use({ viewport: DESKTOP_VIEWPORT })

test('the calendar renders a seeded event for the signed-in person', async ({ page }) => {
  // Name the week explicitly so the check does not depend on which week
  // /calendar opens on by default. The browser and server run in UTC
  // (E2E_TIMEZONE), so the UTC date of the seeded noon is its local date.
  const week = seededNoon().toISOString().slice(0, 10)
  await page.goto(`/calendar?week=${week}`)
  await expect(page).toHaveURL(/\/calendar/)
  await expect(page.getByText(SEEDED_TODAY_EVENT_TITLE).first()).toBeVisible()
})
