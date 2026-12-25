import { beforeEach, describe, expect, it, vi } from 'vitest'

// The hand editor's write (cybond-specs#2). Only the database client is
// mocked: the schema, drizzle's conditions and `updateEventFor` are real, so
// these cases hold whatever shape the write's own condition takes. The race
// itself is proven on Postgres (tests/integration/session-plan-save.pg.test.ts).

const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())
const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())
const mockRevalidate = vi.hoisted(() => vi.fn())
const mockAuth = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn(), reportError: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: mockRevalidate }))
vi.mock('@/db', () => ({ db: { select: mockSelect, update: mockUpdate } }))

import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { saveSessionPlanFor } from '@/server/core/session-plan'
import type { SessionPlan } from '@/lib/schemas/session-plan'

const USER_ID = 'user-a'
const EVENT_ID = '550e8400-e29b-41d4-a716-446655440000'
const UNREADABLE = "This session's details can't be read, so its plan can't be changed."
const CHANGED =
  'This plan changed while you were editing. Reload the page to see the latest version.'
const MAX_BLOCKS = 20

function plan(name = 'Squat'): SessionPlan {
  return {
    routes: [
      {
        id: 'route-a',
        name: 'Main',
        items: [
          {
            id: 'item-a',
            name,
            dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 0 },
            cues: [],
          },
        ],
      },
    ],
  }
}

const NOTE = { id: 'note-a', kind: 'note', text: 'Bring water', shared: true }
const LINK = {
  id: 'link-a',
  kind: 'link',
  label: 'Video',
  url: 'https://example.test/v',
  shared: false,
}

function exercise(stored: SessionPlan): Record<string, unknown> {
  return { id: 'block-x', kind: 'exercise', plan: stored, shared: true }
}

/** The block as a save of a session's plan leaves it: the plan recorded as its own. */
function ownExercise(stored: SessionPlan): Record<string, unknown> {
  return { ...exercise(stored), ownPlan: true }
}

function note(index: number): Record<string, unknown> {
  return { id: `note-${index}`, kind: 'note', text: 'n', shared: false }
}

function row(details: unknown): Record<string, unknown> {
  return {
    id: EVENT_ID,
    userId: USER_ID,
    seriesId: null,
    title: 'Legs',
    description: null,
    location: null,
    startAt: new Date('2026-01-05T18:00:00.000Z'),
    endAt: new Date('2026-01-05T19:00:00.000Z'),
    allDay: false,
    color: null,
    fixed: false,
    remindMinutesBefore: null,
    details,
  }
}

/** Every read answers this row, and the write succeeds. */
function store(details: unknown): void {
  mockSelectLimit.mockResolvedValue([row(details)])
  mockUpdateReturning.mockResolvedValue([row(details)])
}

function save(base: unknown, next: unknown): ReturnType<typeof saveSessionPlanFor> {
  return saveSessionPlanFor(USER_ID, { eventId: EVENT_ID, base, plan: next })
}

function writtenDetails(): unknown {
  return (mockUpdateSet.mock.calls[0]?.[0] as { details?: unknown } | undefined)?.details
}

/** The same row as a session of a series, whose saves mark what a person changed. */
function storeInSeries(details: unknown): void {
  const session = { ...row(details), seriesId: 'series-a' }
  mockSelectLimit.mockResolvedValue([session])
  mockUpdateReturning.mockResolvedValue([session])
}

/** The plan with every item, or only the ones named, marked as set by hand. */
function marked(source: SessionPlan, ids?: readonly string[]): SessionPlan {
  return {
    routes: source.routes.map((route) => ({
      ...route,
      items: route.items.map((item) =>
        ids === undefined || ids.includes(item.id) ? { ...item, edited: true as const } : item,
      ),
    })) as SessionPlan['routes'],
  }
}

/** `plan(name)` with a second exercise after the first. */
function twoItems(name: string, second = 'Row'): SessionPlan {
  const [route] = plan(name).routes
  const [item] = route!.items
  return { routes: [{ ...route!, items: [item!, { ...item!, id: 'item-b', name: second }] }] }
}

function paramsOf(condition: unknown): unknown[] {
  return new PgDialect().sqlToQuery(condition as SQL).params
}

beforeEach(() => {
  vi.resetAllMocks()
  mockSelectWhere.mockReturnValue({ limit: mockSelectLimit })
  mockSelect.mockReturnValue({ from: () => ({ where: mockSelectWhere }) })
  mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
})

describe('saveSessionPlanFor', () => {
  it('swaps the plan inside the exercise block and touches no other block', async () => {
    store([NOTE, exercise(plan()), LINK])

    const result = await save(plan(), plan('Lunge'))

    expect(result).toEqual({ data: { success: true } })
    expect(writtenDetails()).toEqual([NOTE, exercise(plan('Lunge')), LINK])
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('binds the read and the write to the event and the caller', async () => {
    store([exercise(plan())])

    await save(plan(), plan('Lunge'))

    for (const [condition] of mockSelectWhere.mock.calls) {
      expect(paramsOf(condition)).toEqual(expect.arrayContaining([EVENT_ID, USER_ID]))
    }
    expect(paramsOf(mockUpdateWhere.mock.calls[0]?.[0])).toEqual(
      expect.arrayContaining([EVENT_ID, USER_ID]),
    )
  })

  it('revalidates the session page', async () => {
    store([exercise(plan())])

    await save(plan(), plan('Lunge'))

    expect(mockRevalidate).toHaveBeenCalledWith(`/sessions/${EVENT_ID}`)
  })

  it('takes a base whose keys are in another order as the same plan', async () => {
    store([exercise(plan())])
    const route = plan().routes[0]!
    const reordered = { routes: [{ items: route.items, name: route.name, id: route.id }] }

    expect(await save(reordered, plan('Lunge'))).toEqual({ data: { success: true } })
  })

  it.each([
    ['an empty list', []],
    ['other blocks only', [NOTE, LINK]],
    ['a JSON null', null],
  ])('appends a new exercise block when there is none: %s', async (_label, details) => {
    store(details)

    const result = await save(null, plan())

    expect(result).toEqual({ data: { success: true } })
    const written = writtenDetails() as Record<string, unknown>[]
    expect(written.slice(0, -1)).toEqual(details ?? [])
    expect(written.at(-1)).toEqual({
      id: expect.any(String),
      kind: 'exercise',
      plan: plan(),
      shared: false,
    })
    expect(written.at(-1)?.id).not.toBe('')
  })

  it('fills the last free place with a first plan', async () => {
    store(Array.from({ length: MAX_BLOCKS - 1 }, (_, i) => note(i)))

    expect(await save(null, plan())).toEqual({ data: { success: true } })
  })

  it('refuses a first plan when the details are full', async () => {
    store(Array.from({ length: MAX_BLOCKS }, (_, i) => note(i)))

    const result = await save(null, plan())

    expect(result).toEqual({ error: expect.any(String) })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('answers success with no write when the stored plan is already the one sent', async () => {
    store([NOTE, exercise(plan('Lunge'))])

    // The retry after a lost answer: its base is the plan before the save.
    expect(await save(plan(), plan('Lunge'))).toEqual({ data: { success: true } })
    expect(mockUpdate).not.toHaveBeenCalled()
    // The first answer never arrived, so the page it refreshed did not either.
    expect(mockRevalidate).toHaveBeenCalledWith(`/sessions/${EVENT_ID}`)
  })

  describe('when the stored plan already reads as the one sent, in a series', () => {
    it('answers success with no write when it holds the marks of this save', async () => {
      storeInSeries([NOTE, ownExercise(marked(plan('Lunge')))])

      expect(await save(plan(), plan('Lunge'))).toEqual({ data: { success: true } })
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockRevalidate).toHaveBeenCalledWith(`/sessions/${EVENT_ID}`)
    })

    it('answers success with no write for a first plan it already holds marked', async () => {
      storeInSeries([ownExercise(marked(plan()))])

      expect(await save(null, plan())).toEqual({ data: { success: true } })
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('writes the record of its own plan that a change another write stored lacks', async () => {
      storeInSeries([exercise(marked(plan('Lunge')))])

      expect(await save(plan(), plan('Lunge'))).toEqual({ data: { success: true } })
      expect(writtenDetails()).toEqual([ownExercise(marked(plan('Lunge')))])
    })

    it('answers success with no write when the person changed nothing', async () => {
      storeInSeries([exercise(plan())])

      expect(await save(plan(), plan())).toEqual({ data: { success: true } })
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('writes the mark a person’s change lacks there, guarded as any save', async () => {
      const stored = [NOTE, exercise(twoItems('Lunge'))]
      storeInSeries(stored)

      const result = await save(twoItems('Squat'), twoItems('Lunge'))

      expect(result).toEqual({ data: { success: true } })
      expect(writtenDetails()).toEqual([NOTE, ownExercise(marked(twoItems('Lunge'), ['item-a']))])
      expect(paramsOf(mockUpdateWhere.mock.calls[0]?.[0])).toContain(JSON.stringify(stored))
      expect(mockRevalidate).toHaveBeenCalledWith(`/sessions/${EVENT_ID}`)
    })

    it('adds the missing mark beside one already there', async () => {
      storeInSeries([exercise(marked(twoItems('Lunge'), ['item-b']))])

      await save(twoItems('Squat'), twoItems('Lunge'))

      expect(writtenDetails()).toEqual([ownExercise(marked(twoItems('Lunge')))])
    })

    it('marks a first plan that another write stored unmarked', async () => {
      storeInSeries([exercise(plan())])

      expect(await save(null, plan())).toEqual({ data: { success: true } })
      expect(writtenDetails()).toEqual([ownExercise(marked(plan()))])
    })

    it('says the plan changed when the details move before the mark lands', async () => {
      storeInSeries([exercise(plan('Lunge'))])
      mockUpdateReturning.mockResolvedValue([])

      expect(await save(plan(), plan('Lunge'))).toEqual({ error: CHANGED })
    })
  })

  it.each([
    ['a plan was added', [exercise(plan())], null],
    ['the plan is gone', [NOTE], plan()],
    ['the plan differs', [exercise(plan('Press'))], plan()],
  ])('refuses a stale base: %s', async (_label, details, base) => {
    store(details)

    expect(await save(base, plan('Lunge'))).toEqual({ error: CHANGED })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockRevalidate).not.toHaveBeenCalled()
  })

  it.each([
    ['a string', 'garbage'],
    ['an object', { kind: 'exercise' }],
    ['an unknown block kind', [NOTE, { id: 'x', kind: 'poll' }]],
    ['a broken plan', [{ id: 'block-x', kind: 'exercise', plan: { routes: [] }, shared: false }]],
  ])('never overwrites details it cannot read: %s', async (_label, details) => {
    store(details)

    expect(await save(null, plan())).toEqual({ error: UNREADABLE })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('answers Not found for an event that is not the caller’s, and writes nothing', async () => {
    mockSelectLimit.mockResolvedValue([])

    expect(await save(null, plan())).toEqual({ error: 'Not found' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('guards the write with the raw stored details, an invalid diagram included', async () => {
    const stored = exercise(plan())
    const route = plan().routes[0]!
    const broken = {
      ...stored,
      plan: { routes: [{ ...route, items: [{ ...route.items[0], diagram: { nope: true } }] }] },
    }
    store([broken])

    expect(await save(plan(), plan('Lunge'))).toEqual({ data: { success: true } })
    expect(paramsOf(mockUpdateWhere.mock.calls[0]?.[0])).toContain(JSON.stringify([broken]))
  })

  it('says the plan changed when the write finds other details on a row still there', async () => {
    store([exercise(plan())])
    mockUpdateReturning.mockResolvedValue([])

    expect(await save(plan(), plan('Lunge'))).toEqual({ error: CHANGED })
    expect(mockRevalidate).not.toHaveBeenCalled()
  })

  it('answers Not found when the row goes before the write', async () => {
    mockSelectLimit
      .mockResolvedValueOnce([row([exercise(plan())])])
      .mockResolvedValueOnce([row([exercise(plan())])])
      .mockResolvedValue([])
    mockUpdateReturning.mockResolvedValue([])

    expect(await save(plan(), plan('Lunge'))).toEqual({ error: 'Not found' })
  })

  it.each([
    ['a userId', { eventId: EVENT_ID, base: null, plan: plan(), userId: 'someone-else' }],
    ['another key', { eventId: EVENT_ID, base: null, plan: plan(), fixed: false }],
    ['a bad event id', { eventId: 'nope', base: null, plan: plan() }],
    [
      'an id the event update refuses',
      { eventId: '550e8400-e29b-01d4-a716-446655440000', base: null, plan: plan() },
    ],
    ['no base', { eventId: EVENT_ID, plan: plan() }],
    ['no plan', { eventId: EVENT_ID, base: null, plan: null }],
    ['an empty plan', { eventId: EVENT_ID, base: null, plan: { routes: [] } }],
    ['a bad base', { eventId: EVENT_ID, base: { routes: [] }, plan: plan() }],
    ['a plan with an extra key', { eventId: EVENT_ID, base: null, plan: { ...plan(), v: 2 } }],
    ['nothing', undefined],
  ])('refuses input with %s', async (_label, input) => {
    store([])

    const result = await saveSessionPlanFor(USER_ID, input)

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})
