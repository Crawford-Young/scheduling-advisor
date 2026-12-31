import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { isFirstLoadRefresh, openAfterFirstLoad } from '../support/first-load'
import {
  createSession,
  deleteUser,
  firstRunState,
  grantCredits,
  readCalendarPrefs,
  seedNewUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#16, against the real database: a new user with no events sees
// three skippable steps instead of an empty calendar, each saved on Next.
// Every test signs in as its OWN fresh user (seedNewUser), so the seeded
// user other specs read is never touched; deleting the user cascades its
// sessions and prefs.
const THEMES = ['light', 'dark'] as const
const PHONE_VIEWPORT = { width: 375, height: 812 }
// The first visit for a new user compiles the first-run client bundle on the dev server.
const COLD_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const WAKE_6AM_MINUTES = 360
const DEFAULT_SLEEP_MINUTES = 1380

test.use({ timezoneId: E2E_TIMEZONE })

async function signInAsNewUser(
  context: BrowserContext,
  baseURL: string | undefined,
  theme?: (typeof THEMES)[number],
): Promise<string> {
  const { id } = await seedNewUser()
  const token = await createSession(id)
  await context.addCookies([
    { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
  if (theme !== undefined) {
    await context.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  }
  return id
}

async function openFirstRun(page: Page): Promise<void> {
  // A click before the first load has settled can meet a server still busy with it.
  await openAfterFirstLoad(page, '/calendar')
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome to Cybond' })).toBeVisible()
}

/**
 * Waits until the sharing answer is stored. The dialog saves in the background, so
 * a reload or the user's deletion right after the click would abort or orphan it.
 */
async function expectSharingAnswered(userId: string): Promise<void> {
  await expect
    .poll(async () => (await readCalendarPrefs(userId))?.sharingSetupAt != null, {
      timeout: SETTLE_TIMEOUT_MS,
    })
    .toBe(true)
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

test.describe('first run', () => {
  test.beforeEach(() => {
    test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
    test.setTimeout(COLD_TIMEOUT_MS)
  })

  test('shows instead of the empty calendar and step 1 saves the name', async ({
    page,
    context,
    baseURL,
  }) => {
    const userId = await signInAsNewUser(context, baseURL)
    try {
      await openFirstRun(page)
      await expect(page.getByText('Step 1 of 3')).toBeVisible()
      await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toHaveCount(0)
      await page.getByLabel('Name', { exact: true }).fill('Maya R.')
      await page.getByRole('button', { name: 'Next', exact: true }).click()
      await expect(page.getByRole('heading', { level: 2, name: 'Your day' })).toBeFocused()
      const state = await firstRunState(userId)
      expect(state.name).toBe('Maya R.')
      expect(state.firstRunDoneAt).toBeNull()
    } finally {
      await deleteUser(userId)
    }
  })

  test('step 2 saves the awake hours', async ({ page, context, baseURL }) => {
    const userId = await signInAsNewUser(context, baseURL)
    try {
      await openFirstRun(page)
      await page.getByRole('button', { name: 'Next', exact: true }).click()
      // The visible label targets the hour field (TimeInput puts the id there):
      // clicking it focuses that field, whose own name adds "hour".
      const wakeHour = page.getByRole('spinbutton', { name: "I'm usually up hour" })
      await page.getByText("I'm usually up", { exact: true }).click()
      await expect(wakeHour).toBeFocused()
      await wakeHour.fill('6')
      await wakeHour.press('Tab')
      await page.getByRole('button', { name: 'Next', exact: true }).click()
      await expect(page.getByRole('heading', { level: 2, name: 'Start' })).toBeVisible()
      const prefs = await readCalendarPrefs(userId)
      expect(prefs?.workingHoursStart).toBe(WAKE_6AM_MINUTES)
      expect(prefs?.workingHoursEnd).toBe(DEFAULT_SLEEP_MINUTES)
    } finally {
      await deleteUser(userId)
    }
  })

  test('Skip setup stamps the first run done and the calendar shows from then on', async ({
    page,
    context,
    baseURL,
  }) => {
    const userId = await signInAsNewUser(context, baseURL)
    try {
      await openFirstRun(page)
      // The sharing step never shows over the first run; once it is done the
      // sharing question follows (this user has no prefs row yet).
      await expect(page.getByRole('dialog', { name: 'Share with friends?' })).toHaveCount(0)
      // The question follows the save and the page refresh: wait for that answer
      // from the server, then for the dialog.
      const refreshed = page.waitForResponse((response) =>
        isFirstLoadRefresh(response, { pathname: '/calendar' }),
      )
      await page.getByRole('button', { name: 'Skip setup' }).click()
      await refreshed
      const sharing = page.getByRole('dialog', { name: 'Share with friends?' })
      await expect(sharing).toBeVisible()
      await expect.poll(async () => (await firstRunState(userId)).firstRunDoneAt).not.toBeNull()
      await sharing.getByRole('button', { name: 'Keep private' }).click()
      await expectSharingAnswered(userId)
      await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeAttached()
      await page.reload()
      await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeAttached()
      await expect(page.getByRole('heading', { name: 'Welcome to Cybond' })).toHaveCount(0)
    } finally {
      await deleteUser(userId)
    }
  })

  test('Ask Cy opens the chat and the sharing question waits until it closes', async ({
    page,
    context,
    baseURL,
  }) => {
    const userId = await signInAsNewUser(context, baseURL)
    try {
      // Cy is offered only to a user with tokens.
      await grantCredits(userId)
      await openFirstRun(page)
      await page.getByRole('button', { name: 'Next', exact: true }).click()
      // Same guard as the no-token test: wait for step 2 before pressing Next again.
      await expect(page.getByRole('heading', { level: 2, name: 'Your day' })).toBeVisible()
      await page.getByRole('button', { name: 'Next', exact: true }).click()
      await expect(page.getByRole('button', { name: /Add your first event/ })).toHaveCount(0)
      await page.getByRole('button', { name: /Ask Cy to plan my week/ }).click()
      const chat = page.getByRole('dialog', { name: 'Cy assistant' })
      await expect(chat).toBeVisible()
      // Filled for the person to send; nothing is sent for them.
      await expect(chat.getByRole('textbox', { name: 'Message Cy' })).toHaveValue('Plan my week')
      // The refresh has landed (the calendar replaced the first run), so the
      // sharing step is due, yet it never covers the open chat.
      await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeAttached()
      expect((await firstRunState(userId)).firstRunDoneAt).not.toBeNull()
      const sharing = page.getByRole('dialog', { name: 'Share with friends?' })
      await expect(sharing).toHaveCount(0)
      await page.getByRole('button', { name: 'Close panel' }).click()
      await expect(sharing).toBeVisible()
    } finally {
      await deleteUser(userId)
    }
  })

  test('without tokens, step 3 offers a first event instead of Cy and saving it finishes', async ({
    page,
    context,
    baseURL,
  }) => {
    // A new user starts with no tokens.
    const userId = await signInAsNewUser(context, baseURL)
    try {
      await openFirstRun(page)
      await page.getByRole('button', { name: 'Next', exact: true }).click()
      // Next saves before it advances: wait for the step, or the second press lands on step 1.
      await expect(page.getByRole('heading', { level: 2, name: 'Your day' })).toBeVisible()
      await page.getByRole('button', { name: 'Next', exact: true }).click()
      await expect(page.getByRole('heading', { level: 2, name: 'Start' })).toBeVisible()
      await expect(page.getByRole('button', { name: /Ask Cy/ })).toHaveCount(0)
      await page.getByRole('button', { name: /Add your first event/ }).click()
      const dialog = page.getByRole('dialog', { name: 'New event' })
      await dialog.getByLabel('Title').fill('Dentist')
      await dialog.getByRole('button', { name: 'Save' }).click()
      // The event ends the first run: the calendar replaces it, and the
      // sharing question (this user has no prefs row yet) follows.
      const sharing = page.getByRole('dialog', { name: 'Share with friends?' })
      await expect(sharing).toBeVisible()
      expect((await firstRunState(userId)).firstRunDoneAt).not.toBeNull()
      await sharing.getByRole('button', { name: 'Keep private' }).click()
      await expectSharingAnswered(userId)
      await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeAttached()
    } finally {
      await deleteUser(userId)
    }
  })

  test('fits a 375px phone without sideways scrolling', async ({ page, context, baseURL }) => {
    const userId = await signInAsNewUser(context, baseURL)
    try {
      await page.setViewportSize(PHONE_VIEWPORT)
      await openFirstRun(page)
      for (const heading of ['Your name', 'Your day', 'Start']) {
        await expect(page.getByRole('heading', { level: 2, name: heading })).toBeVisible()
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        )
        expect(overflow, `${heading} overflows sideways`).toBeLessThanOrEqual(0)
        if (heading !== 'Start')
          await page.getByRole('button', { name: 'Next', exact: true }).click()
      }
      await expect(page.getByRole('button', { name: 'Skip', exact: true })).toBeInViewport()
    } finally {
      await deleteUser(userId)
    }
  })

  for (const theme of THEMES) {
    test(`every step has no WCAG AA axe violations in the ${theme} theme`, async ({
      page,
      context,
      baseURL,
    }) => {
      const userId = await signInAsNewUser(context, baseURL, theme)
      try {
        await openFirstRun(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expectNoAxeViolations(page)
        await page.getByRole('button', { name: 'Next', exact: true }).click()
        await expect(page.getByRole('heading', { level: 2, name: 'Your day' })).toBeVisible()
        await expectNoAxeViolations(page)
        await page.getByRole('button', { name: 'Next', exact: true }).click()
        await expect(page.getByRole('heading', { level: 2, name: 'Start' })).toBeVisible()
        await page.getByRole('button', { name: /Add something that repeats/ }).click()
        await expect(page.getByRole('group', { name: 'Suggestions' })).toBeVisible()
        await expectNoAxeViolations(page)
      } finally {
        await deleteUser(userId)
      }
    })
  }
})
