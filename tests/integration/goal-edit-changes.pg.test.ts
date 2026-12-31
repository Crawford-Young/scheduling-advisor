import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// An edit of a goal from the open form to the rows (docs/agents/goals.md, "Goal
// edit"): `buildGoalUpdate` names what changed, `saveGoalChanges` merges it with
// what is stored and writes it. Real Postgres through the Neon shim; only the
// session (auth()), the limiter, the viewer's zone, `server-only` and
// `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'UTC' }))

import { randomUUID } from 'node:crypto'
import { asc, eq, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { goals, goalTargets, measures, users } from '@/db/schema'
import { NEW_MEASURE, newTargetDraft, type GoalTargetDraft } from '@/lib/goals/builder'
import { buildGoalUpdate, goalToDrafts, type StoredGoal } from '@/lib/goals/builder-form'
import { NONE_LEFT_ERROR, TOO_MANY_ERROR } from '@/lib/goals/goal-edit'
import { MAX_TARGETS_PER_GOAL, type GoalKind } from '@/lib/schemas/goals'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import { saveGoalChanges } from '@/server/actions/goals'
import { writeNewGoal } from '@/server/goal-writes'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '7c000000-0000-4000-8000-00000000007c'
const DAY_MS = 86_400_000
const ISO_DATE_LENGTH = 10
const STARTED_DAYS_AGO = 14
/** How the edit's batch begins: the goal UPDATE is a CTE. */
const EDIT_BATCH = 'with "edited" as (update "goals"'
const WEEKLY = { kind: 'above', window: 'week', aggregation: 'sum', value: '5' } as const

function dateIn(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString().slice(0, ISO_DATE_LENGTH)
}

interface Seeded {
  readonly id: string
  readonly measureIds: readonly [string, string]
}

/** A goal with one weekly target per label, all reading the first of two measures. */
async function seed(labels: readonly string[], targetDate?: string): Promise<Seeded> {
  const id = randomUUID()
  const measureIds = [randomUUID(), randomUUID()] as const
  await writeNewGoal(db, {
    userId: OWNER,
    goalId: id,
    title: 'Run more',
    ...(targetDate === undefined ? {} : { kind: 'milestone', targetDate }),
    startedOn: dateIn(-STARTED_DAYS_AGO),
    now: new Date(),
    measures: measureIds.map((measureId) => ({
      id: measureId,
      name: `Measure ${measureId}`,
      dimension: 'distance' as const,
      freeUnit: null,
    })),
    targets: labels.map((label) => ({
      measureId: measureIds[0],
      label,
      kind: 'above' as const,
      window: 'week' as const,
      aggregation: 'sum' as const,
      comparator: null,
      value: 30,
      valueHi: null,
      baseline: null,
      startsOn: null,
      dueOn: null,
    })),
  })
  return { id, measureIds }
}

function rowsOf(goalId: string): Promise<(typeof goalTargets.$inferSelect)[]> {
  return db
    .select()
    .from(goalTargets)
    .where(eq(goalTargets.goalId, goalId))
    .orderBy(asc(goalTargets.position))
}

interface Page {
  kind: GoalKind
  targetDate: string
  drafts: GoalTargetDraft[]
  readonly change: (index: number, fields: Partial<GoalTargetDraft>) => void
  readonly add: (label: string, measure: string, fields?: Partial<GoalTargetDraft>) => void
  readonly request: () => unknown
  readonly save: () => Promise<unknown>
}

/** One open edit form: it keeps the goal as it read it. */
async function openPage(id: string): Promise<Page> {
  const [row] = await db.select().from(goals).where(eq(goals.id, id))
  const goal = { ...row!, targets: await rowsOf(id) } as unknown as StoredGoal
  const existing = await db
    .select({
      id: measures.id,
      name: measures.name,
      dimension: measures.dimension,
      freeUnit: measures.freeUnit,
    })
    .from(measures)
    .where(eq(measures.userId, OWNER))
  const page: Page = {
    kind: goal.kind,
    targetDate: goal.targetDate ?? '',
    drafts: goalToDrafts(goal, existing, DEFAULT_UNIT_PREFS),
    change: (index, fields) => {
      page.drafts[index] = { ...page.drafts[index]!, ...fields }
    },
    add: (label, measure, fields = {}) => {
      page.drafts.push({
        ...newTargetDraft(`t${page.drafts.length}`, measure),
        ...WEEKLY,
        label,
        ...fields,
      })
    },
    request: () => {
      const built = buildGoalUpdate(
        goal,
        goal.title,
        page.drafts,
        existing,
        DEFAULT_UNIT_PREFS,
        () => randomUUID(),
        {
          kind: page.kind,
          targetDate: page.targetDate,
          today: dateIn(0),
        },
      )
      if ('errors' in built) throw new Error(JSON.stringify(built.errors))
      return built.input
    },
    save: () => saveGoalChanges(page.request()),
  }
  return page
}

const labelsOf = async (id: string): Promise<string[]> => (await rowsOf(id)).map((t) => t.label)
const valuesOf = async (id: string): Promise<number[]> => (await rowsOf(id)).map((t) => t.value)
const goneError = (label: string): unknown => ({
  error: expect.stringContaining(`“${label}” was changed or removed since this page loaded.`),
})
const saved = (id: string): unknown => ({ data: { id } })

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'goal-edit-changes@example.com' })
})

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  await db.delete(goals).where(eq(goals.userId, OWNER))
  await db.delete(measures).where(eq(measures.userId, OWNER))
})

afterEach(() => restoreFetch())

describe('the order an edit stores', () => {
  it('is the page’s, for a target moved to another measure and one added', async () => {
    const { id, measureIds } = await seed(['A', 'B', 'C'])
    const page = await openPage(id)
    page.change(2, { measure: measureIds[1] })
    page.add('New', measureIds[1])
    expect(await page.save()).toEqual(saved(id))
    expect(await labelsOf(id)).toEqual(['A', 'B', 'C', 'New'])
  })

  it('is the page’s with a gap of one or more places in front of them', async () => {
    for (const [labels, dropped] of [
      [['A', 'B', 'C'], 1],
      [['A', 'B', 'C', 'D'], 2],
    ] as const) {
      const { id, measureIds } = await seed(labels)
      const page = await openPage(id)
      page.change(labels.length - 1, { measure: measureIds[1] })
      page.drafts.splice(1, dropped)
      page.add('New', measureIds[1])
      page.add('Newer', measureIds[1])
      expect(await page.save()).toEqual(saved(id))
      expect(await labelsOf(id)).toEqual(['A', labels.at(-1), 'New', 'Newer'])
    }
  })
})

describe('an edit that lands between another edit’s read and its write', () => {
  it('is merged with when both fit, whatever the stored time’s precision', async () => {
    const { id } = await seed(['A', 'B'])
    // Postgres keeps microseconds, a JS Date milliseconds.
    await db
      .update(goals)
      .set({ updatedAt: sql`'2026-12-01 10:00:00.123456+00'` })
      .where(eq(goals.id, id))
    const page = await openPage(id)
    const other = await openPage(id)
    page.change(0, { value: '99' })
    other.change(1, { value: '41' })
    const raced = justBefore(EDIT_BATCH, () => other.save())
    expect(await page.save()).toEqual(saved(id))
    expect(raced()).toBe(true)
    expect(await valuesOf(id)).toEqual([99, 41])
  })

  it('refuses a change to a target it removed', async () => {
    const { id } = await seed(['A', 'B'])
    const page = await openPage(id)
    const other = await openPage(id)
    page.change(0, { value: '99' })
    other.drafts.splice(0, 1)
    justBefore(EDIT_BATCH, () => other.save())
    expect(await page.save()).toEqual(goneError('A'))
    expect(await labelsOf(id)).toEqual(['B'])
  })

  it('never leaves a goal without a target, or with more than it holds', async () => {
    const pair = await seed(['A', 'B'])
    const page = await openPage(pair.id)
    const other = await openPage(pair.id)
    page.drafts.splice(0, 1)
    other.drafts.splice(1, 1)
    justBefore(EDIT_BATCH, () => other.save())
    expect(await page.save()).toEqual({ error: NONE_LEFT_ERROR })
    expect(await labelsOf(pair.id)).toEqual(['A'])

    const most = await seed(
      Array.from({ length: MAX_TARGETS_PER_GOAL - 1 }, (_, index) => `T${index}`),
    )
    const [one, two] = [await openPage(most.id), await openPage(most.id)]
    one.add('One', most.measureIds[1])
    two.add('Two', most.measureIds[1])
    justBefore(EDIT_BATCH, () => two.save())
    expect(await one.save()).toEqual({ error: TOO_MANY_ERROR })
    expect(await labelsOf(most.id)).toHaveLength(MAX_TARGETS_PER_GOAL)
  })

  it('keeps every checkpoint inside the target date', async () => {
    const { id, measureIds } = await seed(['A'], dateIn(90))
    const page = await openPage(id)
    const other = await openPage(id)
    page.targetDate = dateIn(30)
    other.add('Later', measureIds[1], {
      kind: 'checkpoint',
      window: 'entry',
      aggregation: 'max',
      dueOn: dateIn(80),
    })
    justBefore(EDIT_BATCH, () => other.save())
    expect(await page.save()).toEqual({
      error: expect.stringMatching(/^A checkpoint cannot be after the target date/),
    })
  })
})

describe('a target whose measure changed on two pages', () => {
  it('stays one target: the later save is refused', async () => {
    const { id, measureIds } = await seed(['A', 'B'])
    const page = await openPage(id)
    const other = await openPage(id)
    page.change(0, { measure: measureIds[1], label: 'Here' })
    other.change(0, { measure: measureIds[1], label: 'There' })
    expect(await other.save()).toEqual(saved(id))
    expect(await page.save()).toEqual(goneError('Here'))
    expect(await labelsOf(id)).toEqual(['There', 'B'])
  })
})

describe('one request that arrives twice', () => {
  it('adds a target and its new measure once, and moves a target once', async () => {
    const { id, measureIds } = await seed(['A', 'B'])
    const page = await openPage(id)
    page.add('New', NEW_MEASURE, { newName: 'Laps', newDimension: 'count' })
    page.change(0, { measure: measureIds[1] })
    const input = page.request()
    expect(await saveGoalChanges(input)).toEqual(saved(id))
    expect(await saveGoalChanges(input)).toEqual(saved(id))
    expect(await labelsOf(id)).toEqual(['A', 'B', 'New'])
    expect(await db.$count(measures, eq(measures.name, 'Laps'))).toBe(1)
  })
})
