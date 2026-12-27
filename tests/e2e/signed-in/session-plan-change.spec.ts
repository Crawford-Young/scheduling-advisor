import { createHash, randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import {
  PLAN_CHANGE_TOOL_NAME,
  type PlanChangeInput,
  type PlanChangeProposal,
} from '@/lib/chat/plan-change'
import { buildPlanChangeProposal } from '@/lib/chat/plan-change-proposal'
import { WALK_REFUSALS } from '@/lib/chat/session-walk'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'
import { resolveExerciseBlock } from '@/lib/session-plan-format'
import { axeViolations } from '../support/axe'
import { fakeToolReply } from '../support/cy-stream'
import {
  REMINDER_EVENT_TITLE,
  checkInElsewhere,
  createSession,
  deleteSession,
  deleteUser,
  eventsWithDetailsOf,
  fixEventOf,
  moveToNoon,
  readEventTimes,
  seedWalkUser,
  setPlanOf,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { createPushDevice } from '../support/push-device'
import { settle } from '../support/settle'

// cybond-specs#2: Cy's change to a session's plan, from the walk-through to the
// stored plan, and the session page's Move link to the calendar. `/api/chat` is
// answered here, so no model runs. Each test is its OWN fresh user.
interface Walker {
  readonly id: string
  readonly eventId: string
}

const SQUAT: SessionItem = {
  id: 'squat',
  name: 'Goblet squat',
  dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 90 },
  cues: ['Heels down'],
}
const JOG: SessionItem = {
  id: 'jog',
  name: 'Easy jog',
  dose: { kind: 'duration', minutes: 20 },
  cues: [],
}
const STRETCH: SessionItem = {
  id: 'stretch',
  name: 'Hip stretch',
  dose: { kind: 'hold', holds: 2, holdSec: 30, restSec: 15 },
  cues: ['Breathe out'],
}
const planOf = (...items: readonly SessionItem[]): SessionPlan => ({
  routes: [{ id: 'main', name: 'Main', items: [...items] }],
})
const PLAN = planOf(SQUAT, JOG, STRETCH)
const PLAN_ITEMS = 3
const SWIM = 'Easy swim'
const CHANGE: PlanChangeInput = {
  changes: [
    { item: 'i1', action: 'lower', sets: 2 },
    { item: 'i2', action: 'swap', name: SWIM, minutes: 15 },
  ],
}

const test = base.extend<{ readonly walker: Walker }>({
  timezoneId: E2E_TIMEZONE,
  walker: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedWalkUser(createPushDevice(randomUUID()).subscription, PLAN)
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

const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 120_000
const FIRST_LOAD_TIMEOUT_MS = 60_000
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const DAY_LENGTH = 'YYYY-MM-DD'.length
const WORDS = 'my knee is sore today'
const SUMMARY = `Change the plan of ${REMINDER_EVENT_TITLE}: less Goblet squat, Easy jog to ${SWIM}`
const SCOPE_NOTE = 'This session only. Later sessions keep their plan.'
const DOSES = [
  ['Before', /3 sets of 8/],
  ['After', /2 sets of 8/],
  ['Before', /20 min/],
  ['After', /15 min/],
] as const
const PLAN_CHANGED = 'The plan has changed since Cy made this card. Ask Cy for the change again.'

const startButton = (page: Page): Locator =>
  page.getByRole('button', { name: 'Walk me through it', exact: true })
const moveLink = (page: Page): Locator => page.getByRole('link', { name: 'Move this session' })
const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message Cy' })
const confirmButton = (page: Page): Locator =>
  page.getByRole('button', { name: `Confirm: ${SUMMARY}` })
const savedBadge = (page: Page): Locator => page.getByText('Saved', { exact: true })

async function storedPlan({ id, eventId }: Walker): Promise<SessionPlan | null> {
  const event = (await eventsWithDetailsOf(id)).find((row) => row.id === eventId)
  return resolveExerciseBlock(event?.details ?? null)?.plan ?? null
}

/** What the route's own tool answers for `CHANGE`, from the stored session. */
async function cardFor(walker: Walker): Promise<PlanChangeProposal> {
  const times = await readEventTimes(walker.eventId)
  const plan = await storedPlan(walker)
  const proposal = buildPlanChangeProposal(
    {
      eventId: walker.eventId,
      title: REMINDER_EVENT_TITLE,
      startAt: times?.startAt ?? null,
      endAt: times?.endAt ?? null,
      allDay: false,
      plan,
      planVersion: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
      ownPlan: true,
      inSeries: false,
      checkedIn: false,
    },
    CHANGE,
  )
  if ('error' in proposal) throw new Error(proposal.error)
  return proposal
}

async function openSession(page: Page, { eventId }: Walker): Promise<void> {
  await page.goto(`/sessions/${eventId}`)
  await expect(startButton(page)).toBeVisible({ timeout: FIRST_LOAD_TIMEOUT_MS })
}

/** From the session page to Cy's card, on the keyboard alone. */
async function walkToCard(page: Page, walker: Walker): Promise<string[]> {
  await startButton(page).focus()
  await page.keyboard.press('Enter')
  await page.waitForURL(/\/chat\/[^/]+\?seed=session$/, { timeout: FIRST_LOAD_TIMEOUT_MS })
  await expect(composer(page)).toHaveValue('Walk me through it.')
  const followUps = await fakeToolReply(page, PLAN_CHANGE_TOOL_NAME, {
    ...(await cardFor(walker)),
  })
  await composer(page).fill(WORDS)
  await composer(page).press('Enter')
  await expect(confirmButton(page)).toBeVisible()
  return followUps
}

async function expectSound(page: Page, shot: string): Promise<void> {
  await page.waitForLoadState('networkidle')
  await settle(page)
  if (SCREENSHOT_DIR) await page.screenshot({ path: `${SCREENSHOT_DIR}/${shot}.png` })
  expect(await axeViolations(page)).toEqual([])
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
}

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    const name = `${viewport.width}-${theme}`
    test.describe(name, () => {
      test.beforeEach(async ({ page }) => {
        await page.setViewportSize(viewport)
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      })

      test('a change shows before and after, and only the tap stores it', async ({
        page,
        walker,
      }) => {
        await openSession(page, walker)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expectSound(page, `1-session-${name}`)

        const followUps = await walkToCard(page, walker)
        for (const [term, dose] of DOSES) {
          await expect(
            page.locator('dl > *').filter({ hasText: dose }).and(page.getByRole('definition')),
          ).toBeVisible()
          await expect(page.getByRole('term').filter({ hasText: term }).first()).toBeVisible()
        }
        await expect(page.getByText(SCOPE_NOTE, { exact: true })).toBeVisible()
        await expectSound(page, `2-card-before-${name}`)
        expect(await storedPlan(walker)).toEqual(PLAN)

        await confirmButton(page).focus()
        await page.keyboard.press('Enter')
        await expect(savedBadge(page)).toBeVisible()
        await expect(page.getByRole('link', { name: 'Open the session' })).toBeFocused()
        const items = (await storedPlan(walker))?.routes[0]?.items
        // A one-off session: only one of a series marks what was edited.
        expect(items).toEqual([
          { ...SQUAT, dose: { ...SQUAT.dose, sets: 2 } },
          {
            id: expect.any(String),
            name: SWIM,
            dose: { kind: 'duration', minutes: 15 },
            cues: [],
          },
          STRETCH,
        ])
        await expect.poll(() => followUps.length).toBe(1)
        expect(followUps[0]).toContain('[CONFIRMED]')
        await expectSound(page, `3-card-saved-${name}`)

        await page.getByRole('link', { name: 'Open the session' }).click()
        await page.waitForURL(`**/sessions/${walker.eventId}`)
        await expect(page.locator('main').getByText(SWIM).first()).toBeVisible()
        // The change answers nothing for them: no exercise is marked yet.
        await expect(page.getByRole('radio', { name: 'Partly' })).toHaveCount(PLAN_ITEMS)
        await expect(page.getByRole('radio', { checked: true })).toHaveCount(0)
        await page.mouse.move(0, 0)
        await expectSound(page, `5-session-after-${name}`)
      })

      test('a card for a plan edited since says so and stores nothing', async ({
        page,
        walker,
      }) => {
        await openSession(page, walker)
        const followUps = await walkToCard(page, walker)
        const edited = planOf(JOG, SQUAT)
        await setPlanOf(walker.id, walker.eventId, edited)
        await confirmButton(page).click()
        await expect(page.getByText(PLAN_CHANGED, { exact: true })).toBeVisible()
        await expect(savedBadge(page)).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
        expect(followUps).toEqual([])
        expect(await storedPlan(walker)).toEqual(edited)
        await expectSound(page, `4-card-refused-${name}`)
      })

      test('Move opens the calendar on the day with this session open, once', async ({
        page,
        walker,
      }) => {
        const before = await readEventTimes(walker.eventId)
        const day = before!.startAt!.toISOString().slice(0, DAY_LENGTH)
        await openSession(page, walker)
        await expect(moveLink(page)).toHaveAttribute(
          'href',
          `/calendar?date=${day}&event=${walker.eventId}`,
        )
        await moveLink(page).focus()
        await page.keyboard.press('Enter')
        const form = page.getByRole('dialog', { name: 'Edit event' })
        await expect(form).toBeVisible({ timeout: FIRST_LOAD_TIMEOUT_MS })
        await expect(form.getByLabel('Title')).toHaveValue(REMINDER_EVENT_TITLE)
        await expect(page).not.toHaveURL(/event=/)
        await expectSound(page, `6-move-form-${name}`)
        await page.keyboard.press('Escape')
        await expect(form).toHaveCount(0)
        await expectSound(page, `7-calendar-day-${name}`)
        expect(await readEventTimes(walker.eventId)).toEqual(before)
      })
    })
  }
}

test('a card for a session checked in since says so and stores nothing', async ({
  page,
  walker,
}) => {
  await openSession(page, walker)
  await walkToCard(page, walker)
  await checkInElsewhere(walker)
  await confirmButton(page).click()
  await expect(page.getByText(WALK_REFUSALS.checkedIn, { exact: true })).toBeVisible()
  expect(await storedPlan(walker)).toEqual(PLAN)
})

test('a fixed session has no Move link', async ({ page, walker }) => {
  await openSession(page, walker)
  await expect(moveLink(page)).toBeVisible()
  await fixEventOf(walker.id, walker.eventId)
  await openSession(page, walker)
  await expect(moveLink(page)).toHaveCount(0)
})

test("Move with someone else's event opens the day and says nothing about it", async ({
  page,
  walker,
}) => {
  const other = await seedWalkUser(createPushDevice(randomUUID()).subscription, PLAN)
  try {
    const day = await moveToNoon(walker.eventId, other.eventId)
    const url = `/calendar?date=${day}&event=${other.eventId}`
    // The person's own session is there; two of that title would be the other's too.
    await page.goto(url)
    await expect(page.locator('main').getByText(REMINDER_EVENT_TITLE, { exact: true })).toHaveCount(
      1,
      {
        timeout: FIRST_LOAD_TIMEOUT_MS,
      },
    )
    await page.waitForLoadState('networkidle')
    await settle(page)
    await expect(page.getByRole('dialog', { name: 'Edit event' })).toHaveCount(0)
  } finally {
    await deleteUser(other.id)
  }
})
