import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The plan-change card of a walk-through (cybond-specs#2) against a real
// Postgres (docs/agents/testing-and-qa.md, "Postgres integration tests"): what
// Confirm writes, whose session it may touch, and every card it must refuse.
// The change is what the model would send to the tool; no model runs. Each
// case reads the rows back.

const signedIn = vi.hoisted(() => ({ id: '' }))
vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: async () => ({ user: { id: signedIn.id } }) }))
vi.mock('@/lib/rate-limit-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit-guard')>()),
  checkRateLimit: async () => 'ok',
}))
vi.mock('@/lib/reminder-activity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reminder-activity')>()),
  noteReminderActivity: async () => undefined,
}))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, eventSeries, events, tokenLedger, users } from '@/db/schema'
import { buildCheckInProposal } from '@/lib/chat/check-in-proposal'
import type { PlanChangeInput, PlanChangeProposal } from '@/lib/chat/plan-change'
import { buildPlanChangeProposal } from '@/lib/chat/plan-change-proposal'
import { WALK_REFUSALS } from '@/lib/chat/session-walk'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'
import {
  saveWalkCheckIn,
  saveWalkPlanChange,
  startSessionWalk,
} from '@/server/actions/session-walk'
import { readSessionWalk } from '@/server/session-walk'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '7a000000-0000-4000-8000-00000000007a'
const OTHER = '7b000000-0000-4000-8000-00000000007b'
const CREDITS = 100
const MINUTE_MS = 60_000
const MINUTES_PER_HOUR = 60
const DURATION_MIN = 45
const START = new Date('2026-12-07T17:00:00.000Z')
const LATER = new Date('2026-12-14T17:00:00.000Z')
const SAVED = { data: { success: true } }
const EVENT_UPDATE = 'update "events"'

const SQUAT: SessionItem = {
  id: 'squat',
  name: 'Goblet squat',
  dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 90, weight: '10 kg' },
  cues: ['Heels down'],
}
const RUN: SessionItem = {
  id: 'run',
  name: 'Easy run',
  dose: { kind: 'duration', minutes: 20 },
  cues: ['Talk while you go'],
}
// A dose the person set by hand: nothing about it may change.
const PLANK: SessionItem = {
  id: 'plank',
  name: 'Plank',
  dose: { kind: 'hold', holds: 2, holdSec: 45, restSec: 30 },
  cues: ['Ribs down\nbreathe'],
  edited: true,
}
const PLAN: SessionPlan = {
  routes: [
    { id: 'main', name: 'Main', items: [SQUAT, RUN, PLANK] },
    { id: 'short', name: 'Short', items: [{ ...RUN, id: 'walk', name: 'Walk' }] },
  ],
}
const NOTE = { id: 'note', kind: 'note' as const, text: 'Bring water', shared: true }

/** Swaps the run and takes one set off the squat, as Cy would for a sore knee. */
const CHANGE: PlanChangeInput = {
  changes: [
    { item: 'i2', action: 'swap', name: 'Easy swim', minutes: 15 },
    { item: 'i1', action: 'lower', sets: 2 },
  ],
}

const blocks = (plan: SessionPlan): NonNullable<typeof events.$inferInsert.details> => [
  NOTE,
  { id: 'plan', kind: 'exercise', plan, shared: true },
]

interface Seeded {
  readonly id: string
  readonly laterId: string
  readonly seriesId: string
}

/** Two sessions of one weekly series, the first with a walk-through of its owner's. */
async function seedSeries(plan: SessionPlan = PLAN): Promise<Seeded> {
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Strength',
      freq: 'weekly',
      startMinutes: START.getUTCHours() * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      details: blocks(plan),
    })
    .returning({ id: eventSeries.id })
  const rows = await db
    .insert(events)
    .values(
      [START, LATER].map((startAt) => ({
        userId: OWNER,
        seriesId: series!.id,
        title: 'Strength',
        startAt,
        endAt: new Date(startAt.getTime() + DURATION_MIN * MINUTE_MS),
        details: blocks(plan),
      })),
    )
    .returning({ id: events.id })
  const seeded = { id: rows[0]!.id, laterId: rows[1]!.id, seriesId: series!.id }
  const started = await startSessionWalk(seeded.id)
  if ('error' in started) throw new Error(started.error)
  return seeded
}

/** The card the tool answers for the session as stored now. */
async function cardFor(
  eventId: string,
  change: PlanChangeInput = CHANGE,
): Promise<PlanChangeProposal> {
  const proposal = buildPlanChangeProposal(await readSessionWalk(OWNER, eventId), change)
  if ('error' in proposal) throw new Error(proposal.error)
  return proposal
}

function confirm(card: PlanChangeProposal): ReturnType<typeof saveWalkPlanChange> {
  const { eventId, startAt, planVersion, afterVersion, change, newIds } = card
  return saveWalkPlanChange({ eventId, startAt, planVersion, afterVersion, change, newIds })
}

const rowOf = async (id: string): Promise<typeof events.$inferSelect | undefined> =>
  (await db.select().from(events).where(eq(events.id, id)))[0]

async function planOf(id: string): Promise<SessionPlan> {
  const block = (await rowOf(id))?.details?.find((one) => one.kind === 'exercise')
  if (block?.kind !== 'exercise') throw new Error('no plan')
  return block.plan
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await db.delete(users)
  await db.insert(users).values([
    { id: OWNER, email: 'change-owner@example.test' },
    { id: OTHER, email: 'change-other@example.test' },
  ])
  await db.insert(tokenLedger).values([
    { userId: OWNER, type: 'monthly_grant', amount: CREDITS },
    { userId: OTHER, type: 'monthly_grant', amount: CREDITS },
  ])
  signedIn.id = OWNER
})

afterEach(restoreFetch)

describe('a plan change confirmed in a walk-through, on Postgres', () => {
  it('writes the change to this session alone, and nothing before Confirm', async () => {
    const { id, laterId, seriesId } = await seedSeries()
    const before = await rowOf(id)
    const later = await rowOf(laterId)
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))

    const card = await cardFor(id)
    expect(await rowOf(id)).toEqual(before)

    expect(await confirm(card)).toEqual(SAVED)
    const after = await rowOf(id)
    const swim = {
      id: card.newIds[0],
      name: 'Easy swim',
      dose: { kind: 'duration', minutes: 15 },
      cues: [],
      edited: true,
    }
    const lighter = { ...SQUAT, dose: { ...SQUAT.dose, sets: 2 }, edited: true }
    expect(after?.details).toEqual([
      NOTE,
      {
        id: 'plan',
        kind: 'exercise',
        shared: true,
        ownPlan: true,
        plan: {
          routes: [{ ...PLAN.routes[0], items: [lighter, swim, PLANK] }, PLAN.routes[1]],
        },
      },
    ])
    // Only the details of that one row: no other column, session or series.
    expect({ ...after, details: null, updatedAt: null }).toEqual({
      ...before,
      details: null,
      updatedAt: null,
    })
    expect(await rowOf(laterId)).toEqual(later)
    expect(await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))).toEqual([
      series,
    ])
  })

  it('leaves an item it does not name byte for byte, a hand-set dose included', async () => {
    const { id } = await seedSeries()
    const bytes = async (): Promise<string[]> => {
      const [main, short] = (await planOf(id)).routes
      return [JSON.stringify(main!.items.at(-1)), JSON.stringify(short)]
    }
    const before = await bytes()
    expect(await confirm(await cardFor(id))).toEqual(SAVED)
    expect(await bytes()).toEqual(before)
  })

  it('drops and reorders, and marks no item that only moved', async () => {
    const { id } = await seedSeries()
    const card = await cardFor(id, {
      changes: [{ item: 'i2', action: 'drop' }],
      order: ['i3', 'i1'],
    })
    expect(await confirm(card)).toEqual(SAVED)
    expect((await planOf(id)).routes[0]!.items).toEqual([PLANK, SQUAT])
  })

  it('applies once for two taps, at the same time or one after the other', async () => {
    const { id } = await seedSeries()
    const card = await cardFor(id)
    expect(await Promise.all([confirm(card), confirm(card)])).toEqual([SAVED, SAVED])
    const once = await rowOf(id)
    expect(await confirm(card)).toEqual(SAVED)
    expect(await rowOf(id)).toEqual(once)
    expect((await planOf(id)).routes[0]!.items).toHaveLength(PLAN.routes[0]!.items.length)
  })

  it('refuses an older card once another change is in: its item numbers may be others', async () => {
    const { id } = await seedSeries()
    const older = await cardFor(id, { changes: [{ item: 'i2', action: 'drop' }] })
    await confirm(await cardFor(id, { changes: [{ item: 'i1', action: 'drop' }] }))
    const stored = await rowOf(id)
    expect(await confirm(older)).toEqual({
      error: expect.stringContaining('The plan has changed since'),
      refused: 'changed',
    })
    expect(await rowOf(id)).toEqual(stored)
  })

  it('refuses when a hand edit lands between its read and its write', async () => {
    const { id } = await seedSeries()
    const card = await cardFor(id)
    const byHand = blocks({ routes: [{ id: 'main', name: 'Main', items: [RUN] }] })
    const ran = justBefore(EVENT_UPDATE, () =>
      db.update(events).set({ details: byHand }).where(eq(events.id, id)),
    )
    expect(await confirm(card)).toEqual({
      error: expect.stringContaining('The plan has changed since'),
      refused: 'changed',
    })
    expect(ran()).toBe(true)
    expect((await rowOf(id))?.details).toEqual(byHand)
  })

  it('refuses a session that has moved', async () => {
    const { id } = await seedSeries()
    const card = await cardFor(id)
    await db
      .update(events)
      .set({ startAt: new Date(START.getTime() + MINUTE_MS) })
      .where(eq(events.id, id))
    expect(await confirm(card)).toEqual({
      error: expect.stringContaining('This session has moved'),
      refused: 'changed',
    })
    expect(await planOf(id)).toEqual(PLAN)
  })

  it('refuses a session checked in since, and leaves plan and check-in as they are', async () => {
    const { id } = await seedSeries()
    const card = await cardFor(id)
    await db.insert(checkIns).values({ userId: OWNER, eventId: id, occurredAt: START, results: [] })
    expect(await confirm(card)).toEqual({ error: WALK_REFUSALS.checkedIn, refused: 'changed' })
    expect(await planOf(id)).toEqual(PLAN)
    expect(await db.$count(checkIns)).toBe(1)
  })

  it('refuses a session that is gone', async () => {
    const { id } = await seedSeries()
    const card = await cardFor(id)
    await db.delete(events).where(eq(events.id, id))
    expect(await confirm(card)).toEqual({ error: WALK_REFUSALS.gone, refused: 'gone' })
  })

  it("never changes someone else's session, and says no more than for one that is gone", async () => {
    const { id } = await seedSeries()
    const card = await cardFor(id)
    signedIn.id = OTHER
    expect(await confirm(card)).toEqual({ error: WALK_REFUSALS.gone, refused: 'gone' })
    // A change already in says nothing to them either.
    signedIn.id = OWNER
    expect(await confirm(card)).toEqual(SAVED)
    signedIn.id = OTHER
    expect(await confirm(card)).toEqual({ error: WALK_REFUSALS.gone, refused: 'gone' })
  })

  it('refuses a session of the caller with no walk-through', async () => {
    const { laterId } = await seedSeries()
    const card = await cardFor(laterId)
    expect(await confirm(card)).toHaveProperty('refused', 'changed')
    expect(await planOf(laterId)).toEqual(PLAN)
  })

  it('refuses a harder dose and the last item from a tampered card', async () => {
    const { id } = await seedSeries()
    const card = await cardFor(id)
    const harder: PlanChangeInput = { changes: [{ item: 'i1', action: 'lower', sets: 4 }] }
    expect(await confirm({ ...card, change: harder, newIds: [] })).toEqual({
      error: expect.stringContaining('harder than planned'),
      refused: 'changed',
    })
    const none: PlanChangeInput = { changes: [{ item: 'i4', action: 'drop' }] }
    expect(await confirm({ ...card, change: none, newIds: [] })).toEqual({
      error: 'At least one item has to stay in the plan.',
      refused: 'changed',
    })
    expect(await planOf(id)).toEqual(PLAN)
  })

  it('gives Cy the new plan, and a check-in card of the same chat its items', async () => {
    const { id } = await seedSeries()
    const old = buildCheckInProposal(await readSessionWalk(OWNER, id), {
      items: ['i1', 'i2', 'i3'].map((item) => ({ item, status: 'done' })),
    })
    if ('error' in old) throw new Error(old.error)
    const card = await cardFor(id)
    expect(await confirm(card)).toEqual(SAVED)

    const save = ({
      eventId,
      startAt,
      planVersion,
      routeId,
      results,
    }: typeof old): ReturnType<typeof saveWalkCheckIn> =>
      saveWalkCheckIn({ eventId, startAt, planVersion, routeId, results })
    // One made before the change is refused, as the plan it answers for is gone.
    expect(await save(old)).toHaveProperty('refused', 'changed')
    const next = buildCheckInProposal(await readSessionWalk(OWNER, id), {
      items: ['i1', 'i2', 'i3'].map((item) => ({ item, status: 'done' })),
    })
    if ('error' in next) throw new Error(next.error)
    expect(next.results.map(({ itemId }) => itemId)).toEqual(['squat', card.newIds[0], 'plank'])
    expect(await save(next)).toHaveProperty('data')
  })
})
