import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteSession,
  deleteUser,
  seedGear,
  seedGoalsUser,
  seedTimedEvent,
  seriesVisibilities,
  shareByDefault,
  templateGoalRows,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { settle } from '../support/settle'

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
const DESKTOP = { width: 1280, height: 800 } as const
const WIDTHS = [
  ['1280', DESKTOP],
  ['375', PHONE],
] as const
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
// Compose, save, log, visit the calendar, complete the event and sweep each state at two widths.
const MILESTONE_FLOW_TIMEOUT_MS = 240_000
// Completing an event is a cold server action followed by a refresh.
const ACTION_ATTEMPT_TIMEOUT_MS = 5_000
const MS_PER_HOUR = 3_600_000
// WCAG 2.5.5: a touch target is at least this tall.
const TOUCH_TARGET_PX = 44
// How far a chart mark may sit from where its date puts it.
const CHART_TOLERANCE_PX = 1
// A hit-test probe sits this far inside the control's bottom edge.
const EDGE_PROBE_PX = 2
// WCAG 1.4.12 reads comfortably from here up; a label that wraps needs it.
const MIN_LINE_HEIGHT_RATIO = 1.25
const STARTING_WEIGHT_KG = '80'
const FIRST_RUN_KM = '12'
const EXPO_TITLE = 'Race expo'
// The dates as the goal page writes them: "Apr 11, 2027".
const DATE_LABEL = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: E2E_TIMEZONE,
})

/** A date `days` from the day the server reads as today (server and user both run in UTC). */
function daysFromToday(days: number): string {
  return new Date(Date.now() + days * MS_PER_DAY).toISOString().slice(0, ISO_DATE_LENGTH)
}

function dateLabel(date: string): string {
  return DATE_LABEL.format(new Date(`${date}T00:00:00Z`))
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await settle(page)
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

/** Scrolls the window and every scroll container as far down as each goes, at once. */
async function scrollToBottom(page: Page): Promise<void> {
  await page.evaluate(() => {
    const scrollers = [...document.querySelectorAll('*')].filter((el) =>
      ['auto', 'scroll'].includes(getComputedStyle(el).overflowY),
    )
    for (const el of [document.documentElement, ...scrollers]) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'instant' })
    }
  })
}

/**
 * What a tap on the control's centre and just inside its bottom edge lands on
 * instead of the control: one line per covered probe, none when both reach it.
 */
async function coveredBy(control: Locator, edgeProbe: number): Promise<string[]> {
  return control.evaluate((el, probe) => {
    const box = el.getBoundingClientRect()
    const x = box.left + box.width / 2
    return [box.top + box.height / 2, box.bottom - probe].flatMap((y) => {
      const hit = document.elementFromPoint(x, y)
      if (hit !== null && el.contains(hit)) return []
      const name = hit === null ? 'nothing (off screen)' : `<${hit.tagName.toLowerCase()}>`
      return [`${name} at y=${Math.round(y)} of ${window.innerHeight}`]
    })
  }, edgeProbe)
}

/** Saves the viewport as it stands (E2E_SCREENSHOT_DIR set). */
async function shootViewport(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
}

/**
 * Saves the whole page. The app scrolls inside its own container, so a
 * full-page shot stops at the fold: grow the viewport by the deepest
 * scroller's hidden height first, then put it back.
 */
async function shootPage(page: Page, name: string): Promise<void> {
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
  await shootViewport(page, name)
  await page.setViewportSize(viewport)
}

/** The screen x of a chart mark (a vertical or zero-length line). */
async function markX(mark: Locator): Promise<number> {
  return mark.evaluate((el) => {
    const line = el as SVGLineElement
    return new DOMPoint(line.x1.baseVal.value, line.y1.baseVal.value).matrixTransform(
      line.getScreenCTM()!,
    ).x
  })
}

async function openGoal(page: Page, goalId: string, heading: string): Promise<void> {
  await page.goto(`/goals/${goalId}`)
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
  await settle(page)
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

  // The Done-when scenario, whole, in each theme: two templates make one
  // milestone goal with four targets and its race event; the goal page shows the
  // event, the chart's key dates and the days left; completing the event
  // achieves the goal. Axe runs on each state at both widths.
  for (const theme of THEMES) {
    test(`a Marathon and Lose weight goal is achieved by completing its race event (${theme})`, async ({
      page,
      owner,
    }) => {
      test.setTimeout(MILESTONE_FLOW_TIMEOUT_MS)
      const raceDay = daysFromToday(RACE_IN_DAYS)
      const checkpointDay = daysFromToday(RACE_IN_DAYS - CHECKPOINT_WEEKS_OUT * DAYS_PER_WEEK)
      await page.setViewportSize(DESKTOP)
      await openBuilder(page, theme)
      await pickTemplate(page, 'Marathon', 'Marathon')
      const templates = page.getByRole('group', { name: 'Start from' })
      await templates.getByRole('button', { name: 'Lose weight', exact: true }).click()
      await page.getByLabel('Target date', { exact: true }).fill(raceDay)
      const weightLost = page.getByRole('group', { name: 'Target 4' })
      await weightLost.getByLabel('Starting value (kg)', { exact: true }).fill(STARTING_WEIGHT_KG)
      await expect(page.getByRole('group', { name: 'Target 5' })).toHaveCount(0)
      await expect(page.getByRole('list', { name: 'Still needed' })).toHaveCount(0)
      const habits = page.getByRole('checkbox', { name: /^Add the habit / })
      for (const habit of await habits.all()) await habit.click()
      await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(1)

      for (const [width, viewport] of WIDTHS) {
        await page.setViewportSize(viewport)
        await expectNoAxeViolations(page)
        // Scrolled fully down, nothing fixed (the phone's tab bar) covers the last row.
        // "Add the event …" wraps on a phone: its lines must not sit on each other.
        const lineHeightRatio = await page
          .locator('label[for="goal-add-event"]')
          .evaluate((label) => {
            const style = getComputedStyle(label)
            return Number.parseFloat(style.lineHeight) / Number.parseFloat(style.fontSize)
          })
        expect(lineHeightRatio, `label line height at ${width}px`).toBeGreaterThanOrEqual(
          MIN_LINE_HEIGHT_RATIO,
        )
        await scrollToBottom(page)
        await shootViewport(page, `builder-composed-bottom-${width}-${theme}`)
        for (const name of ['Add target', 'Create goal']) {
          const control = page.getByRole('button', { name, exact: true })
          expect(await coveredBy(control, EDGE_PROBE_PX), `${name} at ${width}px`).toEqual([])
        }
      }
      await page.setViewportSize(DESKTOP)
      await saveGoal(page, 'Marathon')

      const saved = await templateGoalRows(owner.id)
      expect(saved.targets.map((target) => target.kind)).toEqual([
        'above',
        'reach',
        'checkpoint',
        'change',
      ])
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
          templateKeys: ['marathon', 'lose_weight'],
          doneEventId: saved.events[0]!.id,
        },
      ])
      const goalId = saved.goals[0]!.id
      // Another one-off of the owner's, so the done-event picker has a choice to offer.
      const expo = new Date(`${daysFromToday(RACE_IN_DAYS - 1)}T15:00:00Z`)
      await seedTimedEvent(owner.id, EXPO_TITLE, expo, new Date(expo.getTime() + MS_PER_HOUR))

      // One run logged today gives the run charts something to draw.
      const logRun = page.getByRole('form', { name: 'Log Run distance' })
      await logRun.getByLabel('Value (km)', { exact: true }).fill(FIRST_RUN_KM)
      await logRun.getByRole('button', { name: 'Log', exact: true }).click()
      await expect(
        page.getByRole('list', { name: 'Run distance entries' }).getByRole('listitem'),
      ).toHaveCount(1)
      await openGoal(page, goalId, 'Marathon')

      const headline = page
        .locator('section')
        .filter({ has: page.getByRole('heading', { level: 1 }) })
      await expect(headline.getByText('Achieved', { exact: true })).toHaveCount(0)
      await expect(
        headline.getByText(`Target date: ${dateLabel(raceDay)} · ${RACE_IN_DAYS} days left`, {
          exact: true,
        }),
      ).toBeVisible()

      const doneEvent = page.getByRole('region', { name: 'Done event' })
      const eventLink = doneEvent.getByRole('link', { name: 'Marathon', exact: true })
      await expect(eventLink).toHaveAttribute('href', `/calendar?view=day&date=${raceDay}`)
      await expect(
        doneEvent.getByText(`${dateLabel(raceDay)} · Not completed yet`, { exact: true }),
      ).toBeVisible()
      await expect(doneEvent.getByLabel('Event', { exact: true }).getByRole('option')).toHaveText([
        'Choose an event',
        `${EXPO_TITLE} (${dateLabel(daysFromToday(RACE_IN_DAYS - 1))})`,
      ])

      // The longest-run chart: the checkpoint and the race day, as marks and as text.
      const keyDates = page.getByRole('list', { name: 'Longest run key dates' })
      await expect(keyDates.getByRole('listitem')).toHaveText([
        `Checkpoint: Checkpoint run, 10 km by ${dateLabel(checkpointDay)}`,
        `Target date: ${dateLabel(raceDay)}`,
      ])
      const chart = page.getByRole('img', { name: /^Longest run chart: 1 entry, target 32 km, / })
      await expect(chart).toHaveAccessibleName(
        new RegExp(
          `checkpoint Checkpoint run, 10 km by ${dateLabel(checkpointDay)}, target date ${dateLabel(raceDay)}$`,
        ),
      )

      for (const [width, viewport] of WIDTHS) {
        await page.setViewportSize(viewport)
        await expectNoAxeViolations(page)
        // Today's run starts the timeline and race day ends it, so the
        // checkpoint sits that share of the way across, at any chart width.
        const entryX = await markX(chart.locator('[data-point]'))
        const raceX = await markX(chart.locator('[data-target-date]'))
        const checkpointX = await markX(chart.locator('[data-checkpoint]'))
        const share = (RACE_IN_DAYS - CHECKPOINT_WEEKS_OUT * DAYS_PER_WEEK) / RACE_IN_DAYS
        expect(raceX, `race day right of today at ${width}px`).toBeGreaterThan(entryX)
        expect(Math.abs(checkpointX - (entryX + (raceX - entryX) * share))).toBeLessThanOrEqual(
          CHART_TOLERANCE_PX,
        )
        const box = (await chart.boundingBox())!
        expect(raceX).toBeLessThan(box.x + box.width)
        expect(entryX).toBeGreaterThan(box.x)
        // The section's link and buttons; its select keeps the form fields' shared height.
        if (viewport === PHONE) {
          const controls = {
            'the event link': eventLink,
            Clear: doneEvent.getByRole('button', { name: 'Clear done event' }),
            'Set as done event': doneEvent.getByRole('button', { name: 'Set as done event' }),
          }
          for (const [name, control] of Object.entries(controls)) {
            const { height } = (await control.boundingBox())!
            expect(height, `${name} is a touch target`).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
          }
        }
        await shootPage(page, `goal-milestone-${width}-${theme}`)
      }

      // The race is on the calendar, on its day.
      await page.setViewportSize(DESKTOP)
      await eventLink.click()
      await expect(page).toHaveURL(new RegExp(`/calendar\\?view=day&date=${raceDay}$`))
      await expect(page.getByText('Marathon', { exact: true }).first()).toBeVisible()

      // Completing it (Events, the row's own action) achieves the goal. Past
      // is open: once done, the one-off moves there from Upcoming.
      await page.goto('/events?q=Marathon&past=1')
      const complete = page.getByRole('button', { name: 'Mark complete: Marathon', exact: true })
      const completed = page.getByRole('button', { name: 'Mark pending: Marathon', exact: true })
      await expect(async () => {
        if ((await completed.count()) === 0)
          await complete.click({ timeout: ACTION_ATTEMPT_TIMEOUT_MS })
        await expect(completed).toBeVisible({ timeout: ACTION_ATTEMPT_TIMEOUT_MS })
      }).toPass()

      await openGoal(page, goalId, 'Marathon')
      await expect(headline.getByText('Achieved', { exact: true })).toBeVisible()
      await expect(
        headline.getByText(`Target date: ${dateLabel(raceDay)}`, { exact: true }),
      ).toBeVisible()
      await expect(
        doneEvent.getByText(`${dateLabel(raceDay)} · Completed`, { exact: true }),
      ).toBeVisible()
      for (const [width, viewport] of WIDTHS) {
        await page.setViewportSize(viewport)
        await expectNoAxeViolations(page)
        await shootPage(page, `goal-achieved-${width}-${theme}`)
      }
      await page.goto('/goals')
      await expect(page.getByText('Achieved', { exact: true })).toBeVisible()
    })
  }

  test('offers a treadmill run unticked to someone with a treadmill, and adds it private', async ({
    page,
    owner,
  }) => {
    await seedGear(owner.id, [{ name: 'Treadmill' }])
    await shareByDefault(owner.id)
    await page.setViewportSize(PHONE)
    await openBuilder(page, 'dark')
    await pickTemplate(page, 'Run every week', 'Run every week')
    const also = page.getByRole('group', { name: 'Also add' })
    const treadmill = also.getByRole('checkbox', { name: 'Add the habit “Treadmill run”' })
    await expect(treadmill).not.toBeChecked()
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)
    const row = (await also.locator('label', { hasText: 'Treadmill run' }).boundingBox())!
    expect(row.height).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
    if (SCREENSHOT_DIR !== undefined) {
      await also.screenshot({ path: `${SCREENSHOT_DIR}/tread-375.png` })
    }
    await treadmill.click()
    await expect(treadmill).toBeChecked()
    await saveGoal(page, 'Run every week')
    // The outdoor habit takes the shared default; the one from gear does not.
    expect(await seriesVisibilities(owner.id)).toEqual([
      { title: 'Run', visibility: 'friends' },
      { title: 'Treadmill run', visibility: 'private' },
    ])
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
