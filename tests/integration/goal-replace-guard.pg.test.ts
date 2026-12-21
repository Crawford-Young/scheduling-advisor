import { beforeAll, describe, expect, it, vi } from 'vitest'

// `replaceGoal`'s in-batch guard against a real Postgres through the Neon shim
// (#279; docs/agents/goals.md, slice 3 server side): the goal UPDATE is a CTE
// whose SELECT casts a marker to an integer when it matched no row, and only
// that error (22P02 naming the marker) reads as "not editable". Nothing is
// mocked but server-only: the error's shape through the driver is the point.

vi.mock('server-only', () => ({}))

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { goals, goalTargets, users } from '@/db/schema'
import { replaceGoal, writeNewGoal, type GoalWritePlan } from '@/server/goal-writes'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '7a000000-0000-4000-8000-00000000007a'
const DAY_MS = 86_400_000
const ISO_DATE_LENGTH = 10
const STARTED_DAYS_AGO = 14
const KM = 30

function dateIn(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString().slice(0, ISO_DATE_LENGTH)
}

/** A goal with one new measure and one weekly target, written by the app's create batch. */
async function seedGoal(title: string): Promise<{ goalId: string; measureId: string }> {
  const goalId = randomUUID()
  const measureId = randomUUID()
  await writeNewGoal(db, {
    userId: OWNER,
    goalId,
    title,
    startedOn: dateIn(-STARTED_DAYS_AGO),
    measures: [{ id: measureId, name: `${title} km`, dimension: 'distance', freeUnit: null }],
    targets: [target(measureId)],
    now: new Date(),
  })
  return { goalId, measureId }
}

function target(measureId: string): GoalWritePlan['targets'][number] {
  return {
    measureId,
    label: 'Weekly',
    kind: 'above',
    window: 'week',
    aggregation: 'sum',
    comparator: null,
    value: KM,
    valueHi: null,
    baseline: null,
    startsOn: null,
    dueOn: null,
  }
}

function edit(goalId: string, measureId: string, title: string): GoalWritePlan {
  return {
    userId: OWNER,
    goalId,
    title,
    measures: [],
    targets: [target(measureId)],
    now: new Date(),
  }
}

describe('replaceGoal on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values({ id: OWNER, email: 'replace-guard-owner@example.com' })
  })

  it('edits an active goal', async () => {
    const { goalId, measureId } = await seedGoal('Active')
    expect(await replaceGoal(db, edit(goalId, measureId, 'Active, renamed'))).toBe(true)
    const [row] = await db.select({ title: goals.title }).from(goals).where(eq(goals.id, goalId))
    expect(row?.title).toBe('Active, renamed')
  })

  it('answers false for an archived goal and writes nothing', async () => {
    const { goalId, measureId } = await seedGoal('Archived')
    await db.update(goals).set({ archivedAt: new Date() }).where(eq(goals.id, goalId))
    expect(await replaceGoal(db, edit(goalId, measureId, 'Archived, renamed'))).toBe(false)
    const [row] = await db.select({ title: goals.title }).from(goals).where(eq(goals.id, goalId))
    expect(row?.title).toBe('Archived')
    const targets = await db
      .select({ id: goalTargets.id })
      .from(goalTargets)
      .where(eq(goalTargets.goalId, goalId))
    expect(targets).toHaveLength(1)
  })

  it('answers false for a goal that is gone', async () => {
    expect(await replaceGoal(db, edit(randomUUID(), randomUUID(), 'Nobody’s'))).toBe(false)
  })
})
