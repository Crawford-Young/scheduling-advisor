import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The hand editor's write against a real Postgres through the Neon shim
// (cybond-specs#2; docs/agents/mcp-core.md): whose row it may touch, a stale
// base, a write landing between the read and the update, and the blocks it
// must leave alone. Each case reads the row back.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, users } from '@/db/schema'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { saveSessionPlanFor } from '@/server/core/session-plan'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch, statementsOf } from './support/race'

const OWNER = '2a000000-0000-4000-8000-00000000002a'
const OTHER = '2b000000-0000-4000-8000-00000000002b'
const CHANGED =
  'This plan changed while you were editing. Reload the page to see the latest version.'
const UNREADABLE = "This session's details can't be read, so its plan can't be changed."
const NOT_FOUND = 'Not found'
const SAVED = { data: { success: true } }
const EVENT_UPDATE = 'update "events"'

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
            dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 0, perSide: false },
            cues: ['Brace\nthen lift'],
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

function exercise(stored: unknown): Record<string, unknown> {
  return { id: 'block-x', kind: 'exercise', plan: stored, shared: true }
}

/** The block as a save that changes a session's plan leaves it: the plan its own. */
const ownExercise = (stored: unknown): Record<string, unknown> => ({
  ...exercise(stored),
  ownPlan: true,
})

/** A stored row of the owner's holding `details` exactly, readable or not. */
async function seed(details: unknown, fixed = false): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      title: 'Legs',
      startAt: new Date('2026-01-05T18:00:00.000Z'),
      endAt: new Date('2026-01-05T19:00:00.000Z'),
      fixed,
      details: details as never,
    })
    .returning({ id: events.id })
  if (!row) throw new Error('no row')
  return row.id
}

async function read(id: string): Promise<typeof events.$inferSelect | undefined> {
  const [row] = await db.select().from(events).where(eq(events.id, id))
  return row
}

async function detailsOf(id: string): Promise<unknown> {
  return (await read(id))?.details
}

async function setDetails(id: string, details: unknown): Promise<void> {
  await db
    .update(events)
    .set({ details: details as never })
    .where(eq(events.id, id))
}

function save(
  eventId: string,
  base: SessionPlan | null,
  next: SessionPlan,
  userId: string = OWNER,
): ReturnType<typeof saveSessionPlanFor> {
  return saveSessionPlanFor(userId, { eventId, base, plan: next })
}

/** Runs `change` once, right after the first read of the event has answered. */
function afterFirstEventRead(change: () => Promise<unknown>): () => boolean {
  const send = globalThis.fetch
  let ran = false
  globalThis.fetch = async (input, init) => {
    const reply = await send(input, init)
    const reads = statementsOf(init).some(
      (text) => text.startsWith('select') && text.includes('from "events"'),
    )
    if (reads && !ran) {
      ran = true
      globalThis.fetch = send
      await change()
    }
    return reply
  }
  return () => ran
}

describe('saveSessionPlanFor on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values([
      { id: OWNER, email: 'plan-owner@example.com' },
      { id: OTHER, email: 'plan-other@example.com' },
    ])
  })

  afterEach(() => {
    restoreFetch()
  })

  it('swaps the plan and leaves the other blocks and the block’s own fields', async () => {
    const id = await seed([NOTE, exercise(plan()), LINK])

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    expect(await detailsOf(id)).toEqual([NOTE, exercise(plan('Lunge')), LINK])
  })

  it('appends a first plan after the blocks already there', async () => {
    const id = await seed([NOTE])

    expect(await save(id, null, plan())).toEqual(SAVED)
    expect(await detailsOf(id)).toEqual([
      NOTE,
      { id: expect.any(String), kind: 'exercise', plan: plan(), shared: false },
    ])
  })

  it('saves the plan of a fixed event, which moves nothing', async () => {
    const id = await seed([exercise(plan())], true)

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    expect((await read(id))?.fixed).toBe(true)
  })

  it('saves the plan of an event that ends when it starts, and moves nothing', async () => {
    const id = await seed([exercise(plan())])
    const noon = new Date('2026-01-05T12:00:00.000Z')
    await db.update(events).set({ startAt: noon, endAt: noon }).where(eq(events.id, id))

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    const after = await read(id)
    expect(after?.details).toEqual([exercise(plan('Lunge'))])
    expect(after?.startAt).toEqual(noon)
    expect(after?.endAt).toEqual(noon)
  })

  it('takes the same save again after a lost answer', async () => {
    const id = await seed([exercise(plan())])

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    const first = await read(id)
    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    expect(await read(id)).toEqual(first)
  })

  /** The same event as a session of a series, whose saves mark what a person changed. */
  async function seedInSeries(): Promise<string> {
    const [series] = await db
      .insert(eventSeries)
      .values({ userId: OWNER, title: 'Legs', freq: 'daily', startMinutes: 1080, durationMin: 60 })
      .returning({ id: eventSeries.id })
    const id = await seed([exercise(plan())])
    await db.update(events).set({ seriesId: series!.id }).where(eq(events.id, id))
    return id
  }

  /** `plan(name)` with its exercise marked as set by hand. */
  function marked(name: string): SessionPlan {
    const { routes } = plan(name)
    return {
      routes: routes.map((route) => ({
        ...route,
        items: route.items.map((item) => ({ ...item, edited: true as const })),
      })),
    }
  }

  it('marks what a person changed in a session of a series, and takes the save again', async () => {
    const id = await seedInSeries()

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    const first = await read(id)
    expect(first?.details).toEqual([ownExercise(marked('Lunge'))])
    // The answer was lost, so the page still holds the plan as it was, unmarked.
    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    expect(await read(id)).toEqual(first)
  })

  it('marks a change another write stored unmarked meanwhile, once', async () => {
    const id = await seedInSeries()
    await setDetails(id, [NOTE, exercise(plan('Lunge'))])

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    const first = await read(id)
    expect(first?.details).toEqual([NOTE, ownExercise(marked('Lunge'))])
    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    expect(await read(id)).toEqual(first)
  })

  it('takes a base that differs from the stored plan in the marks only', async () => {
    const id = await seedInSeries()
    await setDetails(id, [exercise(marked('Squat'))])

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    expect(await detailsOf(id)).toEqual([ownExercise(marked('Lunge'))])
  })

  it('does not touch another user’s event', async () => {
    const id = await seed([exercise(plan())])

    expect(await save(id, plan(), plan('Lunge'), OTHER)).toEqual({ error: NOT_FOUND })
    expect(await detailsOf(id)).toEqual([exercise(plan())])
  })

  it('refuses a stale base', async () => {
    const id = await seed([exercise(plan('Press'))])

    expect(await save(id, plan(), plan('Lunge'))).toEqual({ error: CHANGED })
    expect(await save(id, null, plan('Lunge'))).toEqual({ error: CHANGED })
    expect(await detailsOf(id)).toEqual([exercise(plan('Press'))])
  })

  it('never overwrites details it cannot read', async () => {
    const unreadable = [NOTE, { id: 'x', kind: 'poll' }]
    const id = await seed(unreadable)

    expect(await save(id, null, plan())).toEqual({ error: UNREADABLE })
    expect(await detailsOf(id)).toEqual(unreadable)
  })

  it('saves over a block stored before the shared flag existed', async () => {
    const id = await seed([{ id: 'block-x', kind: 'exercise', plan: plan() }])

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    expect(await detailsOf(id)).toEqual([{ ...exercise(plan('Lunge')), shared: false }])
  })

  it('saves over a plan whose stored diagram the page drops', async () => {
    const route = plan().routes[0]!
    const broken = {
      routes: [{ ...route, items: [{ ...route.items[0], diagram: { shapes: 'none' } }] }],
    }
    const id = await seed([exercise(broken)])

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    expect(await detailsOf(id)).toEqual([exercise(plan('Lunge'))])
  })

  it('refuses when the details change just before the update', async () => {
    const id = await seed([NOTE, exercise(plan())])
    const theirs = [{ ...NOTE, text: 'Bring a towel' }, exercise(plan())]
    const ran = justBefore(EVENT_UPDATE, () => setDetails(id, theirs))

    expect(await save(id, plan(), plan('Lunge'))).toEqual({ error: CHANGED })
    expect(ran()).toBe(true)
    expect(await detailsOf(id)).toEqual(theirs)
  })

  it('refuses when the details change right after its read', async () => {
    const id = await seed([exercise(plan())])
    const theirs = [exercise(plan('Press'))]
    const ran = afterFirstEventRead(() => setDetails(id, theirs))

    expect(await save(id, plan(), plan('Lunge'))).toEqual({ error: CHANGED })
    expect(ran()).toBe(true)
    expect(await detailsOf(id)).toEqual(theirs)
  })

  it('refuses a first plan when one lands just before the update', async () => {
    const id = await seed([])
    const theirs = [exercise(plan('Press'))]
    const ran = justBefore(EVENT_UPDATE, () => setDetails(id, theirs))

    expect(await save(id, null, plan())).toEqual({ error: CHANGED })
    expect(ran()).toBe(true)
    expect(await detailsOf(id)).toEqual(theirs)
  })

  it('keeps a change to another column made just before the update', async () => {
    const id = await seed([exercise(plan())])
    const ran = justBefore(EVENT_UPDATE, () =>
      db.execute(sql`update events set title = 'Legs and back' where id = ${id}`),
    )

    expect(await save(id, plan(), plan('Lunge'))).toEqual(SAVED)
    expect(ran()).toBe(true)
    expect((await read(id))?.title).toBe('Legs and back')
    expect(await detailsOf(id)).toEqual([exercise(plan('Lunge'))])
  })

  it('answers Not found when the event is deleted just before the update', async () => {
    const id = await seed([exercise(plan())])
    const ran = justBefore(EVENT_UPDATE, () => db.delete(events).where(eq(events.id, id)))

    expect(await save(id, plan(), plan('Lunge'))).toEqual({ error: NOT_FOUND })
    expect(ran()).toBe(true)
  })
})
