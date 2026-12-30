import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// `setGoalDoneEvent`'s write against a real Postgres (#279; docs/agents/goals.md,
// "done event"): the action reads the goal as the caller's active milestone,
// then its UPDATE matches only a goal still active AND still a milestone. The
// race is the app's own edit to ongoing (`writeGoalEdit`, which clears the done
// event), committed just before the UPDATE is sent: the write must not put a
// done event back on an ongoing goal. Only the session (auth()), the limiter,
// `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, goals, users } from '@/db/schema'
import { setGoalDoneEvent } from '@/server/actions/goals'
import { writeGoalEdit, writeNewGoal, type GoalWritePlan } from '@/server/goal-writes'
import { goalAsRead, resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '7b000000-0000-4000-8000-00000000007b'
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const ISO_DATE_LENGTH = 10
const STARTED_DAYS_AGO = 14
const RACE_IN_DAYS = 90
const KM = 42
/** The action's write; `writeGoalEdit`'s own UPDATE is a CTE, so it begins with `with`. */
const GOALS_UPDATE = 'update "goals"'
const NOT_FOUND = { error: 'Goal not found' }

function dateIn(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString().slice(0, ISO_DATE_LENGTH)
}

function target(measureId: string): GoalWritePlan['targets'][number] {
  return {
    measureId,
    label: 'Race',
    kind: 'reach',
    window: 'entry',
    aggregation: 'max',
    comparator: 'gte',
    value: KM,
    valueHi: null,
    baseline: null,
    startsOn: null,
    dueOn: null,
  }
}

/** A milestone goal and a one-off event of the owner's, not yet linked. */
async function seed(): Promise<{ goalId: string; measureId: string; eventId: string }> {
  const goalId = randomUUID()
  const measureId = randomUUID()
  await writeNewGoal(db, {
    userId: OWNER,
    goalId,
    title: 'Marathon',
    kind: 'milestone',
    targetDate: dateIn(RACE_IN_DAYS),
    startedOn: dateIn(-STARTED_DAYS_AGO),
    measures: [{ id: measureId, name: `Race km ${goalId}`, dimension: 'distance', freeUnit: null }],
    targets: [target(measureId)],
    now: new Date(),
  })
  const startAt = new Date(Date.now() + RACE_IN_DAYS * DAY_MS)
  const [event] = await db
    .insert(events)
    .values({ userId: OWNER, title: 'City marathon', startAt, endAt: new Date(+startAt + HOUR_MS) })
    .returning({ id: events.id })
  return { goalId, measureId, eventId: event!.id }
}

async function stored(goalId: string): Promise<{ kind: string; doneEventId: string | null }> {
  const [row] = await db
    .select({ kind: goals.kind, doneEventId: goals.doneEventId })
    .from(goals)
    .where(eq(goals.id, goalId))
  return row!
}

describe('setGoalDoneEvent on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values({ id: OWNER, email: 'done-event-kind-owner@example.com' })
    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  })

  afterEach(() => restoreFetch())

  it('links an active milestone’s done event', async () => {
    const { goalId, eventId } = await seed()
    expect(await setGoalDoneEvent({ goalId, eventId })).toEqual({ data: { goalId, eventId } })
    expect(await stored(goalId)).toEqual({ kind: 'milestone', doneEventId: eventId })
  })

  it('leaves a goal made ongoing after the read without a done event (#279)', async () => {
    const { goalId, eventId } = await seed()
    const asRead = await goalAsRead(goalId)
    const raced = justBefore(GOALS_UPDATE, () =>
      writeGoalEdit(db, {
        userId: OWNER,
        goalId,
        asRead,
        goal: { kind: 'ongoing' },
        measures: [],
        edited: [],
        added: [],
        removed: [],
        now: new Date(),
      }),
    )

    const result = await setGoalDoneEvent({ goalId, eventId })

    expect(raced()).toBe(true)
    expect(result).toEqual(NOT_FOUND)
    expect(await stored(goalId)).toEqual({ kind: 'ongoing', doneEventId: null })
  })
})
