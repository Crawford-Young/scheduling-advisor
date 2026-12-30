import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import {
  EVENTS_TABLE_TITLES,
  createSession,
  deleteSession,
  deleteUser,
  eventsTableOneOffTitle,
  seedEventsTableUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// #258: the Events page opens its delete confirms from code, not from a Radix
// Trigger, so focus must come back to the Delete button after Cancel or Escape
// (Radix returns it only to a Trigger). Each test signs in as its own fresh
// user, so nothing here is shared with another spec.
const test = base.extend<{ readonly signedIn: undefined }>({
  timezoneId: E2E_TIMEZONE,
  signedIn: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedEventsTableUser()
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(undefined)
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

const ONE_OFF = eventsTableOneOffTitle(1)
const SERIES = EVENTS_TABLE_TITLES.mobility
const CLOSERS = ['Cancel', 'Escape'] as const

/**
 * Presses `opener` until the alert dialog shows: a press before hydration does nothing.
 * A series' question opens once its count is in, so a dialog that is up is not pressed
 * past, and a press it lands over gives up and looks again.
 */
async function openDialog(page: Page, opener: Locator): Promise<void> {
  await expect(async () => {
    const dialog = page.getByRole('alertdialog')
    if (!(await dialog.isVisible())) await opener.click({ timeout: 2_000 })
    await expect(dialog).toBeVisible({ timeout: 2_000 })
  }).toPass()
}

async function close(page: Page, how: (typeof CLOSERS)[number]): Promise<void> {
  if (how === 'Escape') await page.keyboard.press('Escape')
  else await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('alertdialog')).toBeHidden()
}

for (const how of CLOSERS) {
  test(`one-off delete confirm returns focus to its Delete button after ${how}`, async ({
    page,
  }) => {
    await page.goto('/events')
    const opener = page.getByRole('button', { name: `Delete event: ${ONE_OFF}` })
    await openDialog(page, opener)
    await close(page, how)
    await expect(opener).toBeFocused()
  })

  test(`series delete confirm returns focus to its Delete button after ${how}`, async ({
    page,
  }) => {
    await page.goto('/events')
    const opener = page.getByRole('button', { name: `Delete series: ${SERIES}` })
    await openDialog(page, opener)
    await close(page, how)
    await expect(opener).toBeFocused()
  })
}
