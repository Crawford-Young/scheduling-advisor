import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { expandAnswers } from '../support/day-answers'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { checkInPromptDismissedKey } from '@/lib/check-in-prompt'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteSession,
  deleteUser,
  REFLECTION_EVENT_TITLES,
  seedReflectionUser,
  type ReflectionUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { settle } from '../support/settle'

// cybond-specs#29 follow-up: the calendar's evening "Check in on today" card
// and the Me page's "Daily check-in" row, both pointing at the day check-in's
// own page, /check-in (#804), each saying where it came from. Each test signs in as its OWN fresh user (seedReflectionUser:
// three events today, UTC, none checked in by the day check-in, the reading
// block untracked so the check-in leaves it out), because the
// shared fixture pre-dismisses today's card for the seeded user. The browser
// clock is pinned to 19:00 today in the pinned zone, past the card's 18:00.
const test = base.extend<{ readonly checkInUser: ReflectionUser }>({
  timezoneId: E2E_TIMEZONE,
  checkInUser: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedReflectionUser()
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(user)
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

const PHONE = { width: 375, height: 812 } as const
const DESKTOP = { width: 1280, height: 800 } as const
const PHONE_SCALE = 2
const THEMES = ['light', 'dark'] as const
const EVENING_HOUR_UTC = 19
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Subpixel rounding between boxes.
const LAYOUT_EPSILON_PX = 1
// Each Ctrl+K hydration probe waits this long for focus before retrying.
const FOCUS_ATTEMPT_TIMEOUT_MS = 500
const CARD_NAME = 'Check in on today'
// The calendar's first Tab stop after the card, where Dismiss hands focus: at
// 1280 the header's Previous step, whichever view is showing (the sidebar
// mini-month that came first went in cybond-specs#47). The regex is the header
// step button's accessible name, "Previous <unit>", where the unit follows the
// view (Day -> "day", 3 days -> "3 days", Week -> "week", Month -> "month"):
// the calendar opens in a view that depends on the viewport and saved prefs,
// so the test must not pin one. Keep it in step with the navigator's labels.
const FIRST_CALENDAR_CONTROL = /^Previous (day|3 days|week|month)$/
const DISMISS_NAME = 'Dismiss the check-in reminder for today'
const CARD_HREF = '/check-in?from=calendar'
const ME_ROW_HREF = '/check-in?from=me'
const TAB_BAR = 'nav[aria-label="Main"]'
const FAB = '[data-testid="chat-fab-wrapper"] button'
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR

type Theme = (typeof THEMES)[number]

interface Box {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
}

/** The seeded day: the date the server reads "today" as (the dev server runs in UTC). */
function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/** Pins the browser clock to 19:00 today and opens today's Day view. */
async function openCalendar(page: Page, theme: Theme = 'dark'): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.clock.setFixedTime(new Date(`${today()}T${EVENING_HOUR_UTC}:00:00Z`))
  await page.goto(`/calendar?view=day&date=${today()}`)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await settle(page)
}

/**
 * Resolves once the page is hydrated: Ctrl+K focusing the global search is an
 * effect-registered window listener, so an SSR-only page ignores the key.
 */
async function waitForHydration(page: Page): Promise<void> {
  const search = page.getByRole('combobox', { name: 'Global search' })
  await expect(async () => {
    await page.keyboard.press('Control+k')
    await expect(search).toBeFocused({ timeout: FOCUS_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  await page.keyboard.press('Escape')
}

function card(page: Page): Locator {
  return page.getByRole('region', { name: CARD_NAME })
}

function box(target: Locator): Promise<Box> {
  return target.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }
  })
}

function overlaps(a: Box, b: Box): boolean {
  return (
    a.left < b.right - LAYOUT_EPSILON_PX &&
    b.left < a.right - LAYOUT_EPSILON_PX &&
    a.top < b.bottom - LAYOUT_EPSILON_PX &&
    b.top < a.bottom - LAYOUT_EPSILON_PX
  )
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
}

async function capture(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
}

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP })

  test('shows in the evening; Dismiss hides it for the day, across a reload', async ({
    page,
    checkInUser,
  }) => {
    await openCalendar(page)
    await expect(card(page)).toBeVisible()
    await expect(card(page).getByText('How did your day go?')).toBeVisible()
    await capture(page, 'check-in-card-1280')

    await card(page).getByRole('button', { name: DISMISS_NAME }).click()
    await expect(card(page)).toHaveCount(0)
    // Focus moves on to the calendar's first control (the next Tab stop)
    // instead of dropping to <body>.
    await expect(page.getByRole('button', { name: FIRST_CALENDAR_CONTROL })).toBeFocused()
    expect(
      await page.evaluate(
        (key) => window.localStorage.getItem(key),
        checkInPromptDismissedKey(checkInUser.id, today()),
      ),
    ).not.toBeNull()

    // The card mounts only after hydration, so its absence counts only once
    // the reloaded page is hydrated.
    await page.reload()
    await waitForHydration(page)
    await expect(card(page)).toHaveCount(0)
  })

  test('"Check in" opens the check-in page, whose back link returns to the Calendar', async ({
    page,
  }) => {
    await openCalendar(page)
    const link = card(page).getByRole('link', { name: 'Check in' })
    await expect(link).toHaveAttribute('href', CARD_HREF)
    await link.click()
    await expect(page).toHaveURL(/\/check-in\?from=calendar$/, { timeout: SETTLE_TIMEOUT_MS })
    const main = page.getByRole('main')
    await expect(main.getByRole('heading', { level: 1, name: 'Daily check-in' })).toBeVisible()
    await expect(main.getByRole('heading', { level: 2, name: /^Today · / })).toBeVisible()
    await expect(main.getByRole('button', { name: 'Save check-in' })).toBeVisible()
    await expect(main.getByRole('link', { name: 'Calendar', exact: true })).toHaveAttribute(
      'href',
      '/calendar',
    )
    // #798: the check-in lists tracked events only.
    await expandAnswers(page)
    await expect(main.getByText(REFLECTION_EVENT_TITLES.walk, { exact: true })).toBeVisible()
    await expect(main.getByText(REFLECTION_EVENT_TITLES.read, { exact: true })).toHaveCount(0)
  })

  test('the card does not sit under the Cy fab', async ({ page }) => {
    await openCalendar(page)
    await expect(card(page)).toBeVisible()
    await expect(page.locator(FAB)).toBeVisible()
    expect(overlaps(await box(card(page)), await box(page.locator(FAB)))).toBe(false)
  })

  test('the Me page leads its Account list with "Daily check-in"', async ({ page }) => {
    await page.goto('/me')
    const account = page.getByRole('navigation', { name: 'Account' })
    const row = account.getByRole('link', { name: 'Daily check-in' })
    await expect(account.getByRole('link').first()).toHaveText('Daily check-in')
    await expect(row).toHaveAttribute('href', ME_ROW_HREF)
    await settle(page)
    await capture(page, 'me-daily-check-in-1280')
    await row.click()
    await expect(page).toHaveURL(/\/check-in\?from=me$/)
    const main = page.getByRole('main')
    await expect(main.getByRole('heading', { level: 2, name: /^Today · / })).toBeVisible()
    await expect(main.getByRole('link', { name: 'Me', exact: true })).toHaveAttribute('href', '/me')
  })

  for (const theme of THEMES) {
    test(`has no WCAG AA axe violations with the card, ${theme} theme`, async ({ page }) => {
      await openCalendar(page, theme)
      await expect(card(page)).toBeVisible()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})

test.describe('at 375px', () => {
  test.use({ viewport: PHONE, deviceScaleFactor: PHONE_SCALE })

  test('fits the width and clears the tab bar; the fab is hidden', async ({ page }) => {
    await openCalendar(page)
    await expect(card(page)).toBeVisible()
    await capture(page, 'check-in-card-375')
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
    const cardBox = await box(card(page))
    expect(cardBox.left).toBeGreaterThanOrEqual(0)
    expect(cardBox.right).toBeLessThanOrEqual(PHONE.width)
    expect(overlaps(cardBox, await box(page.locator(TAB_BAR)))).toBe(false)
    // On phones the Chat tab replaces the fab, so nothing floats over the card.
    await expect(page.locator(FAB)).toBeHidden()
  })

  test('the Me row fits the width', async ({ page }) => {
    await page.goto('/me')
    const row = page.getByRole('navigation', { name: 'Account' }).getByRole('link', {
      name: 'Daily check-in',
    })
    await expect(row).toBeVisible()
    await settle(page)
    // Scrolled into main's view, the row rests above the fixed tab bar.
    await row.scrollIntoViewIfNeeded()
    await capture(page, 'me-daily-check-in-375')
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
    const rowBox = await box(row)
    expect(rowBox.right).toBeLessThanOrEqual(PHONE.width)
    expect(overlaps(rowBox, await box(page.locator(TAB_BAR)))).toBe(false)
  })

  for (const theme of THEMES) {
    test(`has no WCAG AA axe violations with the card, ${theme} theme`, async ({ page }) => {
      await openCalendar(page, theme)
      await expect(card(page)).toBeVisible()
      await capture(page, `check-in-card-375-${theme}`)
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})
