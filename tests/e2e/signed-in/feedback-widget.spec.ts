import type { Locator } from '@playwright/test'
import { test as plain, expect as plainExpect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { FEEDBACK_SEND_FAILED } from '@/lib/feedback-submit'
import { axeViolations } from '../support/axe'
import { openAfterFirstLoad } from '../support/first-load'
import {
  createSession,
  deleteSession,
  seedFeedbackAdmin,
  seedFeedbackAdminWeek,
} from '../support/database'
import {
  E2E_TIMEZONE,
  FEEDBACK_ADMIN_IMAGE,
  FEEDBACK_ADMIN_USER,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { test, expect } from '../support/signed-in'

// cybond-specs#16: the Report button is decided on the server from
// FEEDBACK_ADMIN_EMAILS, which in signed-in mode names only FEEDBACK_ADMIN_USER
// (playwright.config.ts). The placeholder GitHub key fails before any request
// leaves the server, so a submit here files nothing.
const CALENDAR = '/calendar?view=week'
// A cold dev compile of /api/feedback can take a while on first use.
const SUBMIT_TIMEOUT_MS = 60_000
// The default 30 s test budget is shorter than one of those waits, so it would end them early.
const CAPTURE_TEST_TIMEOUT_MS = 2 * SUBMIT_TIMEOUT_MS
const SETTLE_TIMEOUT_MS = 10_000
const THEMES = ['light', 'dark'] as const
const PHONE_VIEWPORT = { width: 375, height: 812 }
const MIN_TAP_TARGET_PX = 44

/**
 * The dialog opens at once and the capture runs behind it, for seconds on a dense week or a
 * loaded runner. So wait on the dialog's own "Capturing screenshot…" line, then look at the
 * result: a capture that failed fails here at once, not at the end of a long wait.
 */
async function expectScreenshotCaptured(dialog: Locator): Promise<void> {
  await plainExpect(dialog.getByText('Capturing screenshot…')).toHaveCount(0, {
    timeout: SUBMIT_TIMEOUT_MS,
  })
  await plainExpect(dialog.getByRole('img', { name: 'Screenshot of the page' })).toBeVisible()
}

test('a signed-in non-admin gets no Report button and a bare 404 from the route', async ({
  page,
}) => {
  await page.goto(CALENDAR)
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Report', exact: true })).toHaveCount(0)

  const res = await page.request.post('/api/feedback', { data: { title: 'x' } })
  expect(res.status()).toBe(404)
  expect(await res.text()).toBe('')
})

plain.use({ timezoneId: E2E_TIMEZONE })

for (const theme of THEMES) {
  plain(
    `the admin captures the page under the CSP and sees a send failure (${theme})`,
    async ({ page, context, baseURL }) => {
      plain.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      plain.setTimeout(CAPTURE_TEST_TIMEOUT_MS)
      await seedFeedbackAdmin()
      const token = await createSession(FEEDBACK_ADMIN_USER.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await context.addInitScript(([value]) => window.localStorage.setItem('theme', value), [
        theme,
      ] as const)
      const cspErrors: string[] = []
      page.on('console', (message) => {
        const text = message.text()
        if (text.includes('Content Security Policy')) {
          cspErrors.push(text)
        }
      })

      try {
        await page.goto(CALENDAR)
        await plainExpect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible()
        const dialog = page.getByRole('dialog', { name: 'Report a problem' })
        // The click is retried only until the widget answers it, by the button reading
        // "Capturing…" or the dialog showing: a click before hydration opens nothing, but a
        // second click while the capture runs finds no "Report" button (it is renamed and the
        // open dialog hides the page) and used to hang until the retry window ended.
        const capturing = page.getByRole('button', { name: 'Capturing…' })
        // So a try that ended before a slow page showed either looks again before it clicks.
        await plainExpect(async () => {
          if (!(await capturing.or(dialog).isVisible())) {
            await page
              .getByRole('button', { name: 'Report', exact: true })
              .click({ timeout: CLICK_TIMEOUT_MS })
          }
          await plainExpect(capturing.or(dialog)).toBeVisible({ timeout: CLICK_TIMEOUT_MS })
        }).toPass({ timeout: SUBMIT_TIMEOUT_MS })
        await plainExpect(dialog).toBeVisible()
        await expectScreenshotCaptured(dialog)
        await plainExpect(async () => plainExpect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })

        await dialog.getByLabel('Title (required)').fill('E2E report')
        const response = page.waitForResponse(
          (r) => r.url().endsWith('/api/feedback') && r.request().method() === 'POST',
          { timeout: SUBMIT_TIMEOUT_MS },
        )
        await dialog.getByRole('button', { name: 'Send report' }).click()
        plainExpect((await response).status()).toBe(500)
        await plainExpect(dialog.getByText(FEEDBACK_SEND_FAILED)).toBeVisible()
        plainExpect(cspErrors).toEqual([])
      } finally {
        await deleteSession(token)
      }
    },
  )
}

// #673: html-to-image inlines every <img> by fetching it, and the CSP's
// connect-src refuses a cross-origin avatar (Google's, in production). The
// shell marks its avatar `data-feedback-widget`, which the library's capture
// skips, so no fetch is made and no CSP error is logged.
// The week is a fixed one filled as a Google import fills it, so no other
// spec's calendar changes.
// A Sunday: a Week URL's date is its rolling window's first day (#754), so it
// shows Sunday to Saturday.
const DENSE_WEEK = { prefix: 'E2E dense', start: '2026-03-01', perDay: 20 } as const
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const DAYS_PER_WEEK = 7
const CLICK_TIMEOUT_MS = 5_000

plain(
  'the admin with a cross-origin avatar captures a dense week under the CSP',
  async ({ page, context, baseURL }) => {
    plain.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
    plain.setTimeout(CAPTURE_TEST_TIMEOUT_MS)
    await seedFeedbackAdmin()
    await seedFeedbackAdminWeek(
      DENSE_WEEK.prefix,
      new Date(`${DENSE_WEEK.start}T00:00:00Z`),
      DENSE_WEEK.perDay,
    )
    // Serve the avatar as Google would, so the shell shows the real image.
    await page.route(FEEDBACK_ADMIN_IMAGE, (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX }),
    )
    const token = await createSession(FEEDBACK_ADMIN_USER.id)
    await context.addCookies([
      { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
    ])
    await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
      INTRO_STORAGE_KEY,
    ] as const)
    const cspErrors: string[] = []
    page.on('console', (message) => {
      const text = message.text()
      if (text.includes('Content Security Policy')) {
        cspErrors.push(text)
      }
    })

    try {
      // After the first load's refresh has committed: the avatar is a client-side image, and a
      // refresh landing mid-capture re-renders the week the capture is cloning.
      await openAfterFirstLoad(page, `/calendar?view=week&date=${DENSE_WEEK.start}`, {
        origin: baseURL,
      })
      await plainExpect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible()
      // The heading comes from the server; the avatar only once 140 chips have hydrated.
      await plainExpect(page.getByRole('img', { name: FEEDBACK_ADMIN_USER.name })).toBeVisible({
        timeout: SUBMIT_TIMEOUT_MS,
      })
      // By its src: the open dialog later hides the page from the accessibility tree.
      const avatar = page.locator(`img[src="${FEEDBACK_ADMIN_IMAGE}"]`)
      await plainExpect(avatar).toHaveCount(1)
      await plainExpect(page.getByText(new RegExp(`^${DENSE_WEEK.prefix} `))).toHaveCount(
        DAYS_PER_WEEK * DENSE_WEEK.perDay,
      )

      const dialog = page.getByRole('dialog', { name: 'Report a problem' })
      // Retried: a click before hydration opens nothing. Never once the dialog is open: it
      // hides the button, so a second click would wait for it until the test ends.
      await plainExpect(async () => {
        if (!(await dialog.isVisible())) {
          await page.getByRole('button', { name: 'Report', exact: true }).click()
        }
        await plainExpect(dialog).toBeVisible({ timeout: SUBMIT_TIMEOUT_MS / 4 })
      }).toPass({ timeout: SUBMIT_TIMEOUT_MS })
      await expectScreenshotCaptured(dialog)
      await plainExpect(dialog.getByText('Screenshot unavailable.')).toHaveCount(0)
      // The shell marks the avatar so the capture skips it (no fetch for the CSP to refuse).
      await plainExpect(avatar).toHaveAttribute('data-feedback-widget', '')
      plainExpect(cspErrors).toEqual([])
    } finally {
      await deleteSession(token)
    }
  },
)

// cybond-specs#18: on a phone Report is a 44px icon button (still named
// "Report"), so the top bar's search keeps the room.
plain.describe('at 375px', () => {
  plain.use({ viewport: PHONE_VIEWPORT })

  for (const theme of THEMES) {
    plain(
      `the admin's Report is an icon-only 44px button (${theme})`,
      async ({ page, context, baseURL }) => {
        plain.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
        plain.setTimeout(CAPTURE_TEST_TIMEOUT_MS)
        await seedFeedbackAdmin()
        const token = await createSession(FEEDBACK_ADMIN_USER.id)
        await context.addCookies([
          { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
        ])
        await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
          INTRO_STORAGE_KEY,
        ] as const)
        await context.addInitScript(([value]) => window.localStorage.setItem('theme', value), [
          theme,
        ] as const)

        try {
          await page.goto(CALENDAR)
          await plainExpect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
          const report = page
            .getByRole('banner')
            .getByRole('button', { name: 'Report', exact: true })
          const box = await report.boundingBox()
          if (box === null) throw new Error('Report has no box')
          plainExpect(Math.round(box.width), 'Report width').toBe(MIN_TAP_TARGET_PX)
          plainExpect(Math.round(box.height), 'Report height').toBe(MIN_TAP_TARGET_PX)
          plainExpect(box.x + box.width, 'Report right edge').toBeLessThanOrEqual(
            PHONE_VIEWPORT.width,
          )
          // The label is for screen readers only: nothing but the icon is painted.
          const label = report.getByText('Report', { exact: true })
          plainExpect(await label.evaluate((el) => getComputedStyle(el).position)).toBe('absolute')
          // The search takes the rest of the bar, and the bar never scrolls sideways.
          const search = await page.getByRole('combobox', { name: 'Global search' }).boundingBox()
          if (search === null) throw new Error('the search has no box')
          plainExpect(search.x + search.width, 'search right edge').toBeLessThanOrEqual(box.x)
          const banner = page.getByRole('banner')
          plainExpect(await banner.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)

          const dialog = page.getByRole('dialog', { name: 'Report a problem' })
          // Retried: a click before hydration opens nothing. Once the dialog is open it hides
          // the button, so a late try looks before it clicks.
          await plainExpect(async () => {
            if (!(await dialog.isVisible())) {
              await report.click({ timeout: CLICK_TIMEOUT_MS })
            }
            await plainExpect(dialog).toBeVisible({ timeout: SUBMIT_TIMEOUT_MS / 4 })
          }).toPass({ timeout: SUBMIT_TIMEOUT_MS })
          await page.keyboard.press('Escape')
          await plainExpect(dialog).toBeHidden()
          await plainExpect(report).toBeFocused()
          await plainExpect(async () => plainExpect(await axeViolations(page)).toEqual([])).toPass({
            timeout: SETTLE_TIMEOUT_MS,
          })
        } finally {
          await deleteSession(token)
        }
      },
    )
  }
})
