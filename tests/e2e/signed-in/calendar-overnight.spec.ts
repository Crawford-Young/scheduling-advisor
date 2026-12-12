import { test as base, expect } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  OVERNIGHT_EVENT_DAY,
  OVERNIGHT_EVENT_START,
  OVERNIGHT_EVENT_TITLE,
  createSession,
  deleteSession,
  deleteUser,
  seedOvernightUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// #671: an event that crosses midnight is drawn as two chips, and the library
// dims the after-midnight one (`opacity-70`), which took its white text to
// 3.1:1. The app's stylesheet keeps it opaque. Each test signs in as its OWN
// fresh user (seedOvernightUser, fixed dates), so no other spec's calendar
// shows the event, and the clock is pinned to the hour CI first failed at.
const test = base.extend<{ readonly overnightUser: string }>({
  timezoneId: E2E_TIMEZONE,
  overnightUser: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const { id } = await seedOvernightUser()
      const token = await createSession(id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(id)
      await deleteSession(token)
      await deleteUser(id)
    },
    { auto: true },
  ],
})

const VIEWPORTS = [
  { name: 'phone', width: 375, height: 812 },
  { name: 'desktop', width: 1280, height: 800 },
] as const
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// The event's own start, the late hour the reminders spec first failed at.
const PINNED_NOW = OVERNIGHT_EVENT_START
// 3 days are anchored on their middle day, so the event's day and the next both show.
const ROUTE = `/calendar?view=3day&date=${OVERNIGHT_EVENT_DAY}`
const CHIPS_PER_OVERNIGHT_EVENT = 2

for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    test(`both chips of an event crossing midnight pass axe (${viewport.name}, ${theme})`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.clock.setFixedTime(new Date(PINNED_NOW))
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto(ROUTE)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))

      // The evening part and the after-midnight part, each a chip of its own.
      const chips = page.getByText(OVERNIGHT_EVENT_TITLE, { exact: true })
      await expect(chips).toHaveCount(CHIPS_PER_OVERNIGHT_EVENT)
      await expect(chips.last()).toBeInViewport()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
}
