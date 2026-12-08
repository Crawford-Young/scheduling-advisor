import { test as base, expect, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteSession,
  deleteUser,
  seedGoalsUser,
  templateGoalRows,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#39 slice 3 against the real database: a goal built from
// templates at /goals/new, with its event and a suggested habit added after
// the save. This is where the milestone and checkpoint CHECK constraints and
// the keyed-measure reuse meet Postgres. Each test signs in as its OWN fresh
// user (seedGoalsUser), so no shared row changes.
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
const THEMES = ['light', 'dark'] as const
type Theme = (typeof THEMES)[number]
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Each hydration probe waits this long before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const MS_PER_DAY = 86_400_000
const DAYS_PER_WEEK = 7
const ISO_DATE_LENGTH = 10
// Far enough out that the template's ten-week checkpoint is still ahead.
const RACE_IN_DAYS = 210
// The Marathon template's relative due dates (src/lib/goals/templates.ts).
const LONG_RUN_WEEKS_OUT = 3
const CHECKPOINT_WEEKS_OUT = 10
const RUNS_PER_WEEK = 3
// A template save is a chain of up to five writes, each a cold action on the dev server.
const SAVE_TIMEOUT_MS = 30_000
const SAVED_WITH_GAPS = /Your goal is saved, but/

/** A date `days` from the day the server reads as today (server and user both run in UTC). */
function daysFromToday(days: number): string {
  return new Date(Date.now() + days * MS_PER_DAY).toISOString().slice(0, ISO_DATE_LENGTH)
}

async function openBuilder(page: Page, theme: Theme): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto('/goals/new')
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(page.getByRole('heading', { level: 1, name: 'New goal' })).toBeVisible()
  await expect(page.getByRole('dialog').or(page.getByRole('alertdialog'))).toHaveCount(0)
}

/** Picks a template, retrying a click that landed before hydration (never unpicking it). */
async function pickTemplate(page: Page, name: string, title: string): Promise<void> {
  const button = page
    .getByRole('group', { name: 'Start from' })
    .getByRole('button', { name, exact: true })
  await expect(async () => {
    if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click()
    await expect(page.getByLabel('Title', { exact: true })).toHaveValue(title, {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass()
}

async function saveGoal(page: Page, heading: string): Promise<void> {
  await page.getByRole('button', { name: 'Create goal' }).click()
  await expect(page).toHaveURL(/\/goals\/[0-9a-f-]{36}$/, { timeout: SAVE_TIMEOUT_MS })
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
  await expect(page.getByText(SAVED_WITH_GAPS)).toHaveCount(0)
}

test.describe('goal templates', () => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)

  test('builds a Marathon goal with its event and one habit, then a second goal reusing the measure', async ({
    page,
    owner,
  }) => {
    const raceDay = daysFromToday(RACE_IN_DAYS)
    await openBuilder(page, 'dark')
    await pickTemplate(page, 'Marathon', 'Marathon')
    await expect(page.getByLabel('Goal kind', { exact: true })).toHaveValue('milestone')
    await page.getByLabel('Target date', { exact: true }).fill(raceDay)
    const checkpoint = page.getByRole('group', { name: 'Target 3' })
    await expect(checkpoint.getByLabel('Goal type', { exact: true })).toHaveValue('checkpoint')
    await expect(checkpoint.getByLabel('Due', { exact: true })).toHaveValue(
      daysFromToday(RACE_IN_DAYS - CHECKPOINT_WEEKS_OUT * DAYS_PER_WEEK),
    )
    await expect(
      page.getByRole('checkbox', { name: 'Add the event “Marathon” on the target date' }),
    ).toBeChecked()
    await page.getByRole('checkbox', { name: 'Add the habit “Long run”' }).click()
    await expect(page.getByRole('checkbox', { name: 'Add the habit “Long run”' })).not.toBeChecked()
    await saveGoal(page, 'Marathon')

    const saved = await templateGoalRows(owner.id)
    expect(saved.measures).toEqual([{ id: expect.any(String), key: 'run_distance' }])
    const measureId = saved.measures[0]!.id
    expect(saved.events).toEqual([
      {
        id: expect.any(String),
        title: 'Marathon',
        startAt: new Date(`${raceDay}T00:00:00.000Z`),
        allDay: true,
      },
    ])
    expect(saved.goals).toEqual([
      {
        id: expect.any(String),
        kind: 'milestone',
        targetDate: raceDay,
        templateKeys: ['marathon'],
        doneEventId: saved.events[0]!.id,
      },
    ])
    expect(saved.targets).toEqual([
      { kind: 'above', dueOn: null },
      { kind: 'reach', dueOn: daysFromToday(RACE_IN_DAYS - LONG_RUN_WEEKS_OUT * DAYS_PER_WEEK) },
      {
        kind: 'checkpoint',
        dueOn: daysFromToday(RACE_IN_DAYS - CHECKPOINT_WEEKS_OUT * DAYS_PER_WEEK),
      },
    ])
    expect(saved.series).toEqual([
      { id: expect.any(String), title: 'Run', tracked: true, weeklyTarget: RUNS_PER_WEEK },
    ])
    expect(saved.links).toEqual([
      { goalId: saved.goals[0]!.id, seriesId: saved.series[0]!.id, promptMeasureId: measureId },
    ])

    // A second template goal reads the same keyed measure: the server reuses
    // the row instead of adding one, and the habit asks for that same measure.
    await openBuilder(page, 'dark')
    await pickTemplate(page, 'Run every week', 'Run every week')
    await saveGoal(page, 'Run every week')
    const both = await templateGoalRows(owner.id)
    expect(both.goals).toHaveLength(2)
    expect(both.measures).toEqual(saved.measures)
    expect(both.links).toHaveLength(2)
    expect(both.links.map((link) => link.promptMeasureId)).toEqual([measureId, measureId])
  })

  for (const theme of THEMES) {
    test(`the builder with templates picked has no axe violations on a phone (${theme})`, async ({
      page,
    }) => {
      await page.setViewportSize(PHONE)
      await openBuilder(page, theme)
      await pickTemplate(page, 'Marathon', 'Marathon')
      await page
        .getByRole('group', { name: 'Start from' })
        .getByRole('button', { name: 'Lose weight', exact: true })
        .click()
      await page.getByLabel('Target date', { exact: true }).fill(daysFromToday(DAYS_PER_WEEK))
      await expect(page.getByRole('list', { name: 'Left out' })).toBeVisible()
      await expect(page.getByRole('list', { name: 'Still needed' })).toBeVisible()
      await page.getByRole('button', { name: 'Create goal' }).click()
      await expect(page.getByText('Check the highlighted fields.')).toBeVisible()
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      expect(overflow).toBeLessThanOrEqual(0)
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
      if (SCREENSHOT_DIR !== undefined) {
        await page.screenshot({
          path: `${SCREENSHOT_DIR}/goal-builder-templates-375-${theme}.png`,
          fullPage: true,
        })
      }
    })
  }
})
