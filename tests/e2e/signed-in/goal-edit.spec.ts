import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  MILESTONE_GOAL,
  createSession,
  deleteSession,
  deleteUser,
  seedGoalsUser,
  seedMilestoneGoal,
  seedRunningGoal,
  storedGoalEdit,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#39 slice 3 against the real database: a stored goal edited at
// /goals/[goalId]/edit. The save is `updateGoal`, which keeps each target's
// row; the page is owner-only and not found for an archived goal. Each test
// signs in as its OWN fresh user (seedGoalsUser), so no shared row changes.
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
type Theme = (typeof THEMES)[number]
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Each hydration probe waits this long before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000
// The save is a cold server action on the dev server, then a route change.
const SAVE_TIMEOUT_MS = 30_000
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const MS_PER_DAY = 86_400_000
const ISO_DATE_LENGTH = 10
const RACE_IN_DAYS = 120
const CHECKPOINT_IN_DAYS = 60
// How far the edit moves the race, and so the checkpoint when asked.
const MOVED_DAYS = 14
const NEW_RACE_KM = 22
// WCAG 2.5.5: a touch target is at least this tall.
const TOUCH_TARGET_PX = 44
// A hit-test probe sits this far inside the control's bottom edge.
const EDGE_PROBE_PX = 2
// On a phone the actions wrap under the title, which keeps nearly the whole row.
const MIN_TITLE_ROW_SHARE = 0.9

const GOAL_TITLE = 'Spring half marathon'
const NEW_TITLE = 'Autumn half marathon'
// Long enough to wrap on a phone: the headline must give it the row.
const LONG_TITLE = 'Run the spring half marathon in under two hours'
const MEASURE = 'Run distance'
const OTHER_TITLE = 'Someone else’s private goal'
const ARCHIVED_TITLE = 'Winter base'
const MOVE_LABEL = 'Move checkpoints by the same number of days'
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

async function seedGoal(userId: string, title: string): Promise<string> {
  const { goalId } = await seedMilestoneGoal(userId, {
    title,
    measureName: MEASURE,
    targetDate: daysFromToday(RACE_IN_DAYS),
    checkpointDueOn: daysFromToday(CHECKPOINT_IN_DAYS),
  })
  return goalId
}

/**
 * Resolves once the route's reveal is over: its view transition and the page's
 * finite fade-ins (a box or a colour mid-fade reads the wrong frame).
 */
async function settle(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      !(document as Document & { activeViewTransition?: unknown }).activeViewTransition &&
      document
        .getAnimations()
        .every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity),
  )
}

async function open(page: Page, path: string, heading: string, theme: Theme): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto(path)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
  await settle(page)
  // A modal (the sharing step, say) would hide the page from axe and the clicks.
  await expect(page.getByRole('dialog').or(page.getByRole('alertdialog'))).toHaveCount(0)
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
async function coveredBy(control: Locator): Promise<string[]> {
  return control.evaluate((el, probe) => {
    const box = el.getBoundingClientRect()
    const x = box.left + box.width / 2
    return [box.top + box.height / 2, box.bottom - probe].flatMap((y) => {
      const hit = document.elementFromPoint(x, y)
      if (hit !== null && el.contains(hit)) return []
      const name = hit === null ? 'nothing (off screen)' : `<${hit.tagName.toLowerCase()}>`
      return [`${name} at y=${Math.round(y)} of ${window.innerHeight}`]
    })
  }, EDGE_PROBE_PX)
}

/**
 * The control's laid-out height. Read in the page, not through `boundingBox()`:
 * that one comes back from single-precision quads, so a 44px control at a
 * fractional offset has read 43.99998.
 */
async function heightOf(control: Locator): Promise<number> {
  return control.evaluate((el) => el.getBoundingClientRect().height)
}

/** Saves the viewport as it stands (E2E_SCREENSHOT_DIR set). */
async function shoot(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  await settle(page)
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
}

/**
 * Moves the target date and waits for the "move checkpoints" choice it brings
 * up. The form answers only once hydrated, so the date is retyped until it
 * does; clearing it first makes every attempt a real change.
 */
async function moveTargetDate(page: Page, date: string): Promise<Locator> {
  const input = page.getByLabel('Target date', { exact: true })
  const move = page.getByRole('checkbox', { name: MOVE_LABEL })
  await expect(async () => {
    await input.fill('')
    await input.fill(date)
    await expect(move).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  return move
}

/** Puts the target date back, which takes the "move checkpoints" choice away. */
async function restoreTargetDate(page: Page, date: string): Promise<void> {
  await page.getByLabel('Target date', { exact: true }).fill(date)
  await expect(page.getByRole('checkbox', { name: MOVE_LABEL })).toHaveCount(0)
}

async function saveChanges(page: Page, goalId: string, heading: string): Promise<void> {
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page).toHaveURL(new RegExp(`/goals/${goalId}$`), { timeout: SAVE_TIMEOUT_MS })
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
}

async function expectNotFound(page: Page, path: string, hidden: string): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Edit goal' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0)
  // Not in the markup either: nothing of the goal was sent.
  expect(await page.content()).not.toContain(hidden)
}

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

test.describe('editing a goal at 1280px', () => {
  test.use({ viewport: DESKTOP })

  test('changes the title and a target value from the goal page', async ({ page, owner }) => {
    const goalId = await seedGoal(owner.id, GOAL_TITLE)
    const before = await storedGoalEdit(goalId)
    await open(page, `/goals/${goalId}`, GOAL_TITLE, 'dark')
    await page.getByRole('link', { name: 'Edit', exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/goals/${goalId}/edit$`))
    await expect(page.getByRole('heading', { level: 1, name: 'Edit goal' })).toBeVisible()

    // Hydration probe: the form reacts to a moved date, then the date goes back.
    await moveTargetDate(page, daysFromToday(RACE_IN_DAYS + MOVED_DAYS))
    await restoreTargetDate(page, daysFromToday(RACE_IN_DAYS))

    const title = page.getByLabel('Title', { exact: true })
    await expect(title).toHaveValue(GOAL_TITLE)
    await title.fill(NEW_TITLE)
    const race = page.getByRole('group', { name: 'Target 1' }).getByLabel('Value (km)', {
      exact: true,
    })
    await expect(race).toHaveValue(String(MILESTONE_GOAL.raceKm))
    await race.fill(String(NEW_RACE_KM))
    await saveChanges(page, goalId, NEW_TITLE)
    await expect(page.getByText(`${NEW_RACE_KM} km`).first()).toBeVisible()

    const after = await storedGoalEdit(goalId)
    expect(after?.title).toBe(NEW_TITLE)
    expect(after?.targetDate).toBe(before?.targetDate)
    // Each target is the same row, edited in place; the checkpoint is as it was.
    expect(after?.targets).toEqual([
      { ...before!.targets[0]!, value: NEW_RACE_KM },
      before!.targets[1]!,
    ])
  })

  test('moves the checkpoint with the target date when asked', async ({ page, owner }) => {
    const goalId = await seedGoal(owner.id, GOAL_TITLE)
    const before = await storedGoalEdit(goalId)
    const newRaceDay = daysFromToday(RACE_IN_DAYS + MOVED_DAYS)
    const newCheckpointDay = daysFromToday(CHECKPOINT_IN_DAYS + MOVED_DAYS)
    await open(page, `/goals/${goalId}/edit`, 'Edit goal', 'light')

    const move = await moveTargetDate(page, newRaceDay)
    await expect(move).not.toBeChecked()
    await expect(
      page.getByText(`The target date moves ${MOVED_DAYS} days later.`, { exact: false }),
    ).toBeVisible()
    await move.check()
    await saveChanges(page, goalId, GOAL_TITLE)

    await expect(page.getByText(`Target date: ${dateLabel(newRaceDay)}`).first()).toBeVisible()
    await expect(page.getByText(`by ${dateLabel(newCheckpointDay)}`).first()).toBeVisible()
    const after = await storedGoalEdit(goalId)
    expect(after?.targetDate).toBe(newRaceDay)
    expect(after?.targets).toEqual([
      before!.targets[0]!,
      { ...before!.targets[1]!, dueOn: newCheckpointDay },
    ])
  })

  test('keeps the checkpoint’s due date when the box is left unticked', async ({ page, owner }) => {
    const goalId = await seedGoal(owner.id, GOAL_TITLE)
    const before = await storedGoalEdit(goalId)
    const newRaceDay = daysFromToday(RACE_IN_DAYS + MOVED_DAYS)
    await open(page, `/goals/${goalId}/edit`, 'Edit goal', 'dark')

    await moveTargetDate(page, newRaceDay)
    await saveChanges(page, goalId, GOAL_TITLE)

    const after = await storedGoalEdit(goalId)
    expect(after?.targetDate).toBe(newRaceDay)
    expect(after?.targets).toEqual(before?.targets)
  })

  test('is not found for another person’s goal and for an archived one', async ({
    page,
    owner,
  }) => {
    const other = await seedGoalsUser()
    try {
      const otherGoalId = await seedGoal(other.id, OTHER_TITLE)
      await expectNotFound(page, `/goals/${otherGoalId}/edit`, OTHER_TITLE)
      // The goal page says the same of it.
      await expectNotFound(page, `/goals/${otherGoalId}`, OTHER_TITLE)
      // Untouched by the visit.
      expect((await storedGoalEdit(otherGoalId))?.title).toBe(OTHER_TITLE)
    } finally {
      await deleteUser(other.id)
    }

    const archived = await seedRunningGoal(owner.id, {
      title: ARCHIVED_TITLE,
      measureName: 'Base distance',
      archived: true,
    })
    await expectNotFound(page, `/goals/${archived.goalId}/edit`, ARCHIVED_TITLE)
    // Its own page still opens, with Restore and no way to edit.
    await open(page, `/goals/${archived.goalId}`, ARCHIVED_TITLE, 'dark')
    await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Edit', exact: true })).toHaveCount(0)
  })
})

// Browser axe (WCAG 2.1 AA, contrast included) on the edit page, with and
// without the "move checkpoints" choice, and on the goal page that links to
// it, in both themes at both widths. With E2E_SCREENSHOT_DIR set, each view is
// saved as the viewport shows it.
for (const [width, viewport] of WIDTHS) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport })

    for (const theme of THEMES) {
      test(`the edit page and the goal page’s Edit link pass axe, ${theme} theme`, async ({
        page,
        owner,
      }) => {
        const goalId = await seedGoal(owner.id, LONG_TITLE)

        await open(page, `/goals/${goalId}`, LONG_TITLE, theme)
        const edit = page.getByRole('link', { name: 'Edit', exact: true })
        await expect(edit).toHaveAttribute('href', `/goals/${goalId}/edit`)
        expect(await heightOf(edit)).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
        await expectNoAxeViolations(page)
        await shoot(page, `goal-edit-link-${width}-${theme}`)

        await open(page, `/goals/${goalId}/edit`, 'Edit goal', theme)
        await expectNoAxeViolations(page)
        await shoot(page, `goal-edit-top-${width}-${theme}`)

        const move = await moveTargetDate(page, daysFromToday(RACE_IN_DAYS + MOVED_DAYS))
        await move.scrollIntoViewIfNeeded()
        await expectNoAxeViolations(page)
        await shoot(page, `goal-edit-move-${width}-${theme}`)
      })
    }
  })
}

test.describe('on a phone', () => {
  test.use({ viewport: PHONE })

  test('the goal’s title keeps its row and the actions wrap under it', async ({ page, owner }) => {
    const goalId = await seedGoal(owner.id, LONG_TITLE)
    await open(page, `/goals/${goalId}`, LONG_TITLE, 'dark')
    const heading = page.getByRole('heading', { level: 1, name: LONG_TITLE })
    const edit = page.getByRole('link', { name: 'Edit', exact: true })
    const title = (await heading.boundingBox())!
    const row = (await heading.locator('xpath=../..').boundingBox())!
    expect(title.width / row.width).toBeGreaterThanOrEqual(MIN_TITLE_ROW_SHARE)
    // Under the title block, not beside it.
    expect((await edit.boundingBox())!.y).toBeGreaterThanOrEqual(title.y + title.height)
    expect(await heightOf(edit)).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
    for (const name of ['Archive', 'Delete']) {
      const button = page.getByRole('button', { name, exact: true })
      expect(await heightOf(button), name).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
    }
  })

  test('the edit form’s last row is tall enough to tap and clear of the tab bar', async ({
    page,
    owner,
  }) => {
    const goalId = await seedGoal(owner.id, GOAL_TITLE)
    await open(page, `/goals/${goalId}/edit`, 'Edit goal', 'dark')
    await scrollToBottom(page)
    const save = page.getByRole('button', { name: 'Save changes' })
    const cancel = page.getByRole('link', { name: 'Cancel' })
    for (const control of [save, cancel]) {
      expect(await heightOf(control)).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
      expect(await coveredBy(control)).toEqual([])
    }
    await cancel.click()
    await expect(page).toHaveURL(new RegExp(`/goals/${goalId}$`))
    await expect(page.getByRole('heading', { level: 1, name: GOAL_TITLE })).toBeVisible()
  })
})
