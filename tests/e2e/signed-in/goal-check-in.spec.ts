import { test as base, expect, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  CHECK_IN_GOAL,
  addMeasureEntry,
  checkInEntryValues,
  createSession,
  deleteSession,
  deleteUser,
  measureEntryCount,
  seedCheckInGoal,
  seedGoalsUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { settle } from '../support/settle'

// cybond-specs#39 slice 2 against the real database: link a habit to a weekly
// distance goal, check its occurrence in with a distance on /check-in and
// on its session page, and see the goal's weekly total rise. A re-save changes
// the value in place: the partial unique index on (check_in_id, measure_id) is
// the ON CONFLICT target, proven here on real Postgres. Each test signs in as
// its OWN fresh user (seedGoalsUser), so no shared row changes.
const test = base.extend<{ readonly owner: { readonly id: string } }>({
  timezoneId: E2E_TIMEZONE,
  owner: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedGoalsUser()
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
const WIDTHS = [
  ['375', PHONE],
  ['1280', DESKTOP],
] as const
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Each hydration probe waits this long before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 2_000
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const { title: GOAL_TITLE, measure: MEASURE, habit: HABIT } = CHECK_IN_GOAL
const DISTANCE_FIELD = `${MEASURE} (km), ${HABIT}`

/** The date the server reads "today" as (the dev server and the user both run in UTC). */
function today(): string {
  return new Date().toISOString().slice(0, 10)
}

async function open(page: Page, path: string, heading: RegExp | string): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { name: heading }).first()).toBeVisible()
  await settle(page)
  await expect(page.getByRole('dialog').or(page.getByRole('alertdialog'))).toHaveCount(0)
}

async function cleanPage(page: Page): Promise<void> {
  // Retried briefly: an element still mid reveal-fade reads as low contrast.
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBe(0)
}

/** Saves the whole page, grown by the deepest scroller's hidden height (the app scrolls inside). */
async function shoot(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  const viewport = page.viewportSize()!
  const hidden = await page.evaluate(() =>
    Math.max(
      0,
      ...[...document.querySelectorAll('*')]
        .filter((el) => ['auto', 'scroll'].includes(getComputedStyle(el).overflowY))
        .map((el) => el.scrollHeight - el.clientHeight),
    ),
  )
  await page.setViewportSize({ width: viewport.width, height: viewport.height + hidden })
  await settle(page)
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
  await page.setViewportSize(viewport)
}

function weekly(page: Page, km: number) {
  return page.getByText(`${km} of 30 km this week`, { exact: true }).first()
}

/** Chooses Did on the habit's row, retrying a click that landed before hydration. */
async function answerDid(page: Page): Promise<void> {
  const did = page
    .getByRole('radiogroup', { name: `Did you do it? ${HABIT}` })
    .getByRole('radio', { name: 'Did', exact: true })
  await expect(async () => {
    await did.click()
    await expect(did).toHaveAttribute('aria-checked', 'true', {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass()
}

/** Opens the day check-in's collapsed Did / Didn't list (#800), retrying across hydration. */
async function expandAnswers(page: Page): Promise<void> {
  const toggle = page.getByRole('button', {
    name: /^Did(?: \d+ · Didn't \d+| \/ Didn't · none answered yet)$/,
  })
  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass()
}

async function saveDay(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Save check-in' }).click()
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible()
  // The empty alert is display:none (empty:hidden), so a role query cannot find it.
  await expect(
    page.getByRole('region', { name: /^Today · / }).locator('[role="alert"]'),
  ).toBeEmpty()
}

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

test.describe('goal values at check-in, 1280px', () => {
  test.use({ viewport: DESKTOP })

  test('links Morning run, checks in 8 km on /check-in, the weekly total rises; a re-save replaces it', async ({
    page,
    owner,
  }) => {
    const { goalId, measureId } = await seedCheckInGoal(owner.id, { session: false, linked: false })
    await addMeasureEntry(owner.id, measureId, 2, today())

    // Link the habit on the goal page, asking its check-in for the distance.
    await open(page, `/goals/${goalId}`, GOAL_TITLE)
    await expect(weekly(page, 2)).toBeVisible()
    const asks = page.getByText(`asks for: ${MEASURE}`, { exact: true })
    await expect(async () => {
      if (await asks.isVisible()) return
      const form = page.getByRole('form', { name: 'Link a habit' })
      await form.getByLabel('Habit', { exact: true }).selectOption({ label: HABIT })
      await form
        .getByLabel('Check-in measure (optional)', { exact: true })
        .selectOption({ label: MEASURE })
      await form.getByRole('button', { name: 'Link habit' }).click()
      await expect(asks).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
    }).toPass()

    // Check in: Did, 8 km.
    await open(page, '/check-in', /^Today · /)
    await expandAnswers(page)
    await expect(page.getByRole('group', { name: `For your goals, ${HABIT}` })).toBeVisible()
    await answerDid(page)
    await page.getByRole('spinbutton', { name: DISTANCE_FIELD }).fill('8')
    await saveDay(page)
    expect(await checkInEntryValues(owner.id)).toEqual([8])

    await open(page, `/goals/${goalId}`, GOAL_TITLE)
    await expect(weekly(page, 10)).toBeVisible()

    // A reload shows the logged value; changing only it resends only it, in place.
    await open(page, '/check-in', /^Today · /)
    await expandAnswers(page)
    const distance = page.getByRole('spinbutton', { name: DISTANCE_FIELD })
    await expect(distance).toHaveValue('8')
    await expect(page.getByText('Saved.', { exact: true })).toBeVisible()
    await distance.fill('12')
    await expect(page.getByText('Not saved yet.', { exact: true })).toBeVisible()
    await saveDay(page)
    expect(await checkInEntryValues(owner.id)).toEqual([12])
    expect(await measureEntryCount(owner.id)).toBe(2)

    await open(page, `/goals/${goalId}`, GOAL_TITLE)
    await expect(weekly(page, 14)).toBeVisible()
  })

  test('the session page check-in logs its value, and a re-save replaces it', async ({
    page,
    owner,
  }) => {
    const { goalId, eventId } = await seedCheckInGoal(owner.id, { session: true, linked: true })
    await open(page, `/sessions/${eventId}`, HABIT)
    const distance = page.getByRole('spinbutton', { name: `${MEASURE} (km)` })
    const done = page.getByRole('radio', { name: 'Done', exact: true })
    await expect(async () => {
      await done.click()
      await expect(done).toHaveAttribute('aria-checked', 'true', {
        timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
      })
    }).toPass()
    await distance.fill('8')
    const bar = page.getByRole('group', { name: 'Session actions' })
    await bar.getByRole('button', { name: 'Save check-in' }).click()
    await expect(bar.getByText('Saved.', { exact: true })).toBeVisible()
    expect(await checkInEntryValues(owner.id)).toEqual([8])

    await distance.fill('11')
    await expect(bar.getByText('Not saved yet.', { exact: true })).toBeVisible()
    await bar.getByRole('button', { name: 'Save check-in' }).click()
    await expect(bar.getByText('Saved.', { exact: true })).toBeVisible()
    expect(await checkInEntryValues(owner.id)).toEqual([11])

    await open(page, `/goals/${goalId}`, GOAL_TITLE)
    await expect(weekly(page, 11)).toBeVisible()
  })
})

for (const [label, viewport] of WIDTHS) {
  test.describe(`goal values at check-in, ${label}px`, () => {
    test.use({ viewport })

    for (const theme of THEMES) {
      test(`/check-in, the session page and the goal page pass axe, ${theme} theme`, async ({
        page,
        owner,
      }) => {
        const { goalId, eventId } = await seedCheckInGoal(owner.id, { session: true, linked: true })
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)

        await open(page, '/check-in', /^Today · /)
        await expandAnswers(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expect(page.getByRole('group', { name: `For your goals, ${HABIT}` })).toBeVisible()
        await cleanPage(page)
        if (label === '375') await shoot(page, `goal-check-in-day-${theme}`)

        await open(page, `/sessions/${eventId}`, HABIT)
        await expect(page.getByRole('group', { name: 'For your goals' })).toBeVisible()
        await cleanPage(page)
        if (label === '375') await shoot(page, `goal-check-in-session-${theme}`)

        await open(page, `/goals/${goalId}`, GOAL_TITLE)
        await expect(page.getByText(`asks for: ${MEASURE}`, { exact: true })).toBeVisible()
        await cleanPage(page)
        if (label === '375') await shoot(page, `goal-check-in-goal-${theme}`)
      })
    }
  })
}
