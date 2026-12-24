import type { Locator } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { axeViolations } from '../support/axe'
import { openAfterFirstLoad } from '../support/first-load'
import {
  OVERNIGHT_EVENT_DAY,
  createSession,
  deleteSession,
  deleteUser,
  seedOvernightUser,
  seedTemplateSourceEvent,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// A planned session's chip shows what is in it (cybond-specs#2): two sessions
// with one title on two days each name their own items. Each test signs in as
// its own fresh user (seedOvernightUser: awake all day, fixed dates).
const SESSION_TITLE = 'Strength'
const NEXT_DAY = '2026-03-12'
const FIRST_LINE = 'Squat, Push-up, Row +1 more'
const SECOND_LINE = 'Deadlift, Dip'
const PINNED_NOW = `${OVERNIGHT_EVENT_DAY}T12:00:00Z`

function planOf(names: readonly string[]): SessionPlan {
  return {
    routes: [
      {
        id: 'main',
        name: 'Main',
        items: names.map((name, i) => ({
          id: `item-${i}`,
          name,
          dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 60 },
          cues: [],
        })),
      },
    ],
  }
}

const test = base.extend<{ readonly chipUser: string }>({
  timezoneId: E2E_TIMEZONE,
  chipUser: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const { id } = await seedOvernightUser()
      const sessions = [
        { day: OVERNIGHT_EVENT_DAY, names: ['Squat', 'Push-up', 'Row', 'Plank'] },
        { day: NEXT_DAY, names: ['Deadlift', 'Dip'] },
      ]
      for (const { day, names } of sessions) {
        await seedTemplateSourceEvent(id, {
          title: SESSION_TITLE,
          startAt: new Date(`${day}T12:00:00Z`),
          endAt: new Date(`${day}T14:00:00Z`),
          color: 'blue',
          details: [{ id: 'plan', kind: 'exercise', plan: planOf(names), shared: false }],
        })
      }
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
const ROUTE = `/calendar?view=3day&date=${OVERNIGHT_EVENT_DAY}`
const NO_FILL = 'rgba(0, 0, 0, 0)'

/** The fill of the chip that draws `line`: the nearest ancestor button's background. */
function chipFill(line: Locator): Promise<string> {
  return line.evaluate((el) => {
    const chip = el.closest('button, [role="button"]')
    return chip === null ? 'no chip' : getComputedStyle(chip).backgroundColor
  })
}

for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    test(`each session chip shows its own items and passes axe (${viewport.name}, ${theme})`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.clock.setFixedTime(new Date(PINNED_NOW))
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await openAfterFirstLoad(page, ROUTE)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))

      const first = page.getByText(FIRST_LINE, { exact: true })
      await expect(first).toBeVisible()
      await expect(page.getByText(SECOND_LINE, { exact: true })).toBeVisible()
      // A library colour the Tailwind config doesn't name leaves the chip see-through.
      const fill = await chipFill(first)
      expect(fill).toMatch(/^(rgb|oklch|color)/)
      expect(fill).not.toBe(NO_FILL)
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })

      // The popover repeats the line once, above the link to the session.
      await first.click()
      const link = page.getByRole('link', { name: 'Open session' })
      await expect(link).toBeVisible()
      await expect(first).toHaveCount(2) // one on the chip, one in its popover
      const lineBox = (await first.last().boundingBox())!
      const linkBox = (await link.boundingBox())!
      expect(lineBox.y + lineBox.height).toBeLessThanOrEqual(linkBox.y)
    })
  }
}
