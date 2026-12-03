import { test, expect } from '../support/signed-in'
import { E2E_TIMEZONE, SEEDED_TODAY_EVENT_TITLE } from '../support/e2e-config'
import { seededEventStart } from '../support/database'

const DESKTOP_VIEWPORT = { width: 1440, height: 1000 }

test.use({ viewport: DESKTOP_VIEWPORT })

/** YYYY-MM-DD of `instant` on the browser's wall clock (the fixture pins E2E_TIMEZONE). */
function weekParam(instant: Date): string {
  // en-CA formats a date as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: E2E_TIMEZONE }).format(instant)
}

test('the calendar renders a seeded event for the signed-in person', async ({ page }) => {
  // Open the week setup seeded, read back from the database, so neither a run
  // that crosses a week boundary nor /calendar's default week can move it.
  const week = weekParam(await seededEventStart(SEEDED_TODAY_EVENT_TITLE))
  await page.goto(`/calendar?week=${week}`)
  await expect(page).toHaveURL(/\/calendar\?week=/)
  await expect(page.getByText(SEEDED_TODAY_EVENT_TITLE).first()).toBeVisible()
})
