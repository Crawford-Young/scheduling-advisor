import type { BrowserContext, Locator, Page } from '@playwright/test'
import { test, expect } from '../support/test'
import { DEFAULT_SLEEP_MINUTES, DEFAULT_WAKE_MINUTES } from '@/lib/calendar-windows'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { createSession, deleteUser, readCalendarPrefs, seedNewUser } from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#28: per-day wake and sleep hours live in their own Settings
// section. These SAVE, so every test signs in as its OWN fresh user
// (seedNewUser) and the seeded user's hours, which calendar specs read, are
// never touched; deleting the user cascades its sessions and prefs.
const THEMES = ['light', 'dark'] as const
const COLD_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Each hydration probe waits this long before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000
const DEFAULT_HOURS = { wake: DEFAULT_WAKE_MINUTES, sleep: DEFAULT_SLEEP_MINUTES }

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

function section(page: Page): Locator {
  return page.getByRole('region', { name: 'Day overrides' })
}

function listedDays(page: Page): Locator {
  return section(page).getByRole('list', { name: 'Day overrides' }).getByRole('listitem')
}

async function openSettings(page: Page): Promise<void> {
  await page.goto('/settings')
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
}

/** Picks a day in "Add a day", retrying until it lists: a pick before hydration does nothing. */
async function addDay(page: Page, day: string): Promise<void> {
  await expect(async () => {
    if ((await listedDays(page).filter({ hasText: day }).count()) === 0) {
      await page.getByRole('combobox', { name: 'Add a day' }).click()
      await page.getByRole('option', { name: day }).click({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
    }
    await expect(listedDays(page).filter({ hasText: day })).toHaveCount(1, {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass()
}

async function save(page: Page): Promise<void> {
  const bar = page.getByRole('group', { name: 'Unsaved changes' })
  await bar.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Settings saved.')).toBeVisible()
  await expect(bar).toHaveCount(0)
}

async function savedOverrides(userId: string): Promise<unknown> {
  return (await readCalendarPrefs(userId))?.dayOverrides
}

test.describe('Settings day overrides', () => {
  test.beforeEach(() => {
    test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
    test.setTimeout(COLD_TIMEOUT_MS)
  })

  test('add, see listed, clear one, clear all — each saved with the one Save', async ({
    page,
    context,
    baseURL,
  }) => {
    const userId = await signInAsNewUser(context, baseURL)
    try {
      await openSettings(page)
      await expect(
        section(page).getByText(
          'Use different wake and sleep hours on specific days. Days without an override use your default hours.',
        ),
      ).toBeVisible()
      await expect(section(page).getByText('No overrides yet.')).toBeVisible()

      await addDay(page, 'Wednesday')
      await addDay(page, 'Monday')
      await expect(listedDays(page)).toHaveText([/^Monday/, /^Wednesday/])
      await expect(page.getByRole('button', { name: 'Monday, 7:00 AM – 11:00 PM' })).toBeVisible()
      await save(page)
      await expect
        .poll(() => savedOverrides(userId))
        .toEqual({
          '1': DEFAULT_HOURS,
          '3': DEFAULT_HOURS,
        })

      await page.reload()
      await expect(listedDays(page)).toHaveText([/^Monday/, /^Wednesday/])
      await page.getByRole('button', { name: 'Clear Monday' }).click()
      await expect(listedDays(page)).toHaveText([/^Wednesday/])
      await save(page)
      await expect.poll(() => savedOverrides(userId)).toEqual({ '3': DEFAULT_HOURS })

      await addDay(page, 'Friday')
      await page.getByRole('button', { name: 'Clear all overrides' }).click()
      await expect(section(page).getByText('No overrides yet.')).toBeVisible()
      await save(page)
      await expect.poll(() => savedOverrides(userId)).toEqual({})
      await page.reload()
      await expect(section(page).getByText('No overrides yet.')).toBeVisible()
    } finally {
      await deleteUser(userId)
    }
  })

  for (const theme of THEMES) {
    test(`the section with overrides listed has no axe violations in the ${theme} theme`, async ({
      page,
      context,
      baseURL,
    }) => {
      const userId = await signInAsNewUser(context, baseURL, theme)
      try {
        await openSettings(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await addDay(page, 'Saturday')
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      } finally {
        await deleteUser(userId)
      }
    })
  }
})
