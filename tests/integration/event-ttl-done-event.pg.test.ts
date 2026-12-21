import { beforeEach, describe, expect, it, vi } from 'vitest'

// The expired-event sweep against a real Postgres (#279; docs/agents/calendar.md,
// "TTL auto-delete"): it deletes the caller's old pending one-offs, but never
// the event an active milestone goal names as its done event, which `ON DELETE
// SET NULL` would unlink, even once the goal is overdue. An archived goal's done
// event is swept like any other (owner ruling on #279: "Sweep archived ones").
// The exemption is the SQL's NOT EXISTS, so only the
// session (auth()) is mocked. The signed-in e2e twin is
// tests/e2e/signed-in/goal-done-event-ttl.spec.ts.

vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs, events, goals, users } from '@/db/schema'
import { deleteExpiredEvents } from '@/server/actions/event-ttl'
import { writeNewGoal } from '@/server/goal-writes'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '6a000000-0000-4000-8000-00000000006a'
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const ISO_DATE_LENGTH = 10
const TTL_DAYS = 7
const ENDED_DAYS_AGO = 30
const STARTED_DAYS_AGO = 60
const RACE_IN_DAYS = 120
const OVERDUE_RACE_IN_DAYS = -10

const DONE_TITLE = 'Trail race'
const SWEPT_TITLE = 'Old coffee catch-up'

function dateIn(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString().slice(0, ISO_DATE_LENGTH)
}

interface Seeded {
  readonly goalId: string
  readonly doneEventId: string
}

async function seed(targetInDays: number): Promise<Seeded> {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'ttl-done-owner@example.com' })
  await db.insert(calendarPrefs).values({ userId: OWNER, ttlDays: TTL_DAYS })
  const ended = new Date(Date.now() - ENDED_DAYS_AGO * DAY_MS)
  const expired = (title: string): typeof events.$inferInsert => ({
    userId: OWNER,
    title,
    startAt: new Date(ended.getTime() - HOUR_MS),
    endAt: ended,
  })
  const [done] = await db
    .insert(events)
    .values([expired(DONE_TITLE), expired(SWEPT_TITLE)])
    .returning({ id: events.id, title: events.title })
  const goalId = randomUUID()
  const measureId = randomUUID()
  await writeNewGoal(db, {
    userId: OWNER,
    goalId,
    title: 'Finish the trail race',
    kind: 'milestone',
    targetDate: dateIn(targetInDays),
    startedOn: dateIn(-STARTED_DAYS_AGO),
    measures: [{ id: measureId, name: 'Trail km', dimension: 'distance', freeUnit: null }],
    targets: [
      {
        measureId,
        label: 'Race',
        kind: 'reach',
        window: 'entry',
        aggregation: 'max',
        comparator: 'gte',
        value: 30,
        valueHi: null,
        baseline: null,
        startsOn: null,
        dueOn: null,
      },
    ],
    now: new Date(),
  })
  expect(done?.title).toBe(DONE_TITLE)
  await db.update(goals).set({ doneEventId: done!.id }).where(eq(goals.id, goalId))
  return { goalId, doneEventId: done!.id }
}

async function setArchived(goalId: string, archived: boolean): Promise<void> {
  await db
    .update(goals)
    .set({ archivedAt: archived ? new Date() : null })
    .where(eq(goals.id, goalId))
}

async function leftTitles(): Promise<string[]> {
  const left = await db.select({ title: events.title }).from(events).where(eq(events.userId, OWNER))
  return left.map((e) => e.title)
}

async function linkOf(goalId: string): Promise<string | null | undefined> {
  const [goal] = await db
    .select({ doneEventId: goals.doneEventId })
    .from(goals)
    .where(eq(goals.id, goalId))
  return goal?.doneEventId
}

describe('deleteExpiredEvents on Postgres', () => {
  beforeEach(() => {
    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  })

  it('keeps a goal’s done event and its link, and still sweeps the rest', async () => {
    const { goalId, doneEventId } = await seed(RACE_IN_DAYS)
    expect(await deleteExpiredEvents()).toEqual({ data: { deleted: 1 } })
    expect(await leftTitles()).toEqual([DONE_TITLE])
    expect(await linkOf(goalId)).toBe(doneEventId)
  })

  it('keeps the done event of an active goal past its target date', async () => {
    const { goalId, doneEventId } = await seed(OVERDUE_RACE_IN_DAYS)
    expect(await deleteExpiredEvents()).toEqual({ data: { deleted: 1 } })
    expect(await leftTitles()).toEqual([DONE_TITLE])
    expect(await linkOf(goalId)).toBe(doneEventId)
  })

  it('sweeps an archived goal’s done event, which unlinks it', async () => {
    const { goalId } = await seed(RACE_IN_DAYS)
    await setArchived(goalId, true)
    expect(await deleteExpiredEvents()).toEqual({ data: { deleted: 2 } })
    expect(await leftTitles()).toEqual([])
    expect(await linkOf(goalId)).toBeNull()
  })

  it('keeps the done event of a goal restored before the sweep', async () => {
    const { goalId, doneEventId } = await seed(RACE_IN_DAYS)
    await setArchived(goalId, true)
    await setArchived(goalId, false)
    expect(await deleteExpiredEvents()).toEqual({ data: { deleted: 1 } })
    expect(await leftTitles()).toEqual([DONE_TITLE])
    expect(await linkOf(goalId)).toBe(doneEventId)
  })
})
