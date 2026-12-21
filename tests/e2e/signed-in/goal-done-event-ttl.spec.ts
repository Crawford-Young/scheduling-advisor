import { randomUUID } from 'node:crypto'
import { test as base, expect } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import {
  createSession,
  deleteSession,
  deleteUser,
  eventsOfUser,
  executeRaw,
  seedGoalsUser,
  seedMilestoneGoal,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// The expired-event sweep (`deleteExpiredEvents`, run as /calendar renders)
// against the real database (#279): it deletes the person's old pending
// one-offs, but never the event an active milestone goal names as its done event,
// which would null `goals.done_event_id` and unlink the race. The test signs
// in as its OWN fresh user (seedGoalsUser), so no shared row changes.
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

const COLD_ROUTE_TIMEOUT_MS = 90_000
const SWEEP_TIMEOUT_MS = 30_000
const MS_PER_DAY = 86_400_000
const ISO_DATE_LENGTH = 10
const TTL_DAYS = 7
// Both events ended this long ago: past the TTL, so the sweep's to judge.
const ENDED_DAYS_AGO = 30
const RACE_IN_DAYS = 120
const CHECKPOINT_IN_DAYS = 60

const GOAL_TITLE = 'Trail race'
const MEASURE = 'Trail distance'
const DONE_TITLE = 'Trail race (the run itself)'
const SWEPT_TITLE = 'Old coffee catch-up'

function daysFromToday(days: number): string {
  return new Date(Date.now() + days * MS_PER_DAY).toISOString().slice(0, ISO_DATE_LENGTH)
}

/** A pending, untracked one-off that ended `ENDED_DAYS_AGO` days ago: the sweep's kind. */
async function seedExpiredEvent(userId: string, title: string): Promise<string> {
  const id = randomUUID()
  await executeRaw(
    `insert into events (id, user_id, title, start_at, end_at) values ('${id}', '${userId}', ` +
      `'${title}', now() - interval '${ENDED_DAYS_AGO} days 1 hour', ` +
      `now() - interval '${ENDED_DAYS_AGO} days')`,
  )
  return id
}

test.describe('the expired-event sweep and a goal’s done event', () => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)

  test('keeps the done event and its link, and still sweeps the rest', async ({ page, owner }) => {
    const { goalId } = await seedMilestoneGoal(owner.id, {
      title: GOAL_TITLE,
      measureName: MEASURE,
      targetDate: daysFromToday(RACE_IN_DAYS),
      checkpointDueOn: daysFromToday(CHECKPOINT_IN_DAYS),
    })
    const doneId = await seedExpiredEvent(owner.id, DONE_TITLE)
    await seedExpiredEvent(owner.id, SWEPT_TITLE)
    await executeRaw(`update goals set done_event_id = '${doneId}' where id = '${goalId}'`)
    await executeRaw(
      `update calendar_prefs set ttl_days = ${TTL_DAYS} where user_id = '${owner.id}'`,
    )
    const titles = async (): Promise<string[]> =>
      (await eventsOfUser(owner.id)).map((e) => e.title).sort()
    expect(await titles()).toEqual([SWEPT_TITLE, DONE_TITLE].sort())

    // The calendar runs the sweep as it renders.
    await page.goto('/calendar', { timeout: COLD_ROUTE_TIMEOUT_MS })
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeAttached()
    await expect.poll(titles, { timeout: SWEEP_TIMEOUT_MS }).toEqual([DONE_TITLE])

    // The goal still names it: the done event shows on the goal's page.
    await page.goto(`/goals/${goalId}`, { timeout: COLD_ROUTE_TIMEOUT_MS })
    const done = page.getByRole('region', { name: 'Done event' })
    await expect(done.getByRole('link', { name: DONE_TITLE })).toBeVisible({
      timeout: COLD_ROUTE_TIMEOUT_MS,
    })
  })
})
