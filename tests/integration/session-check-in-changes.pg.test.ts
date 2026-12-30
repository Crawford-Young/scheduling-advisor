import { beforeEach, describe, expect, it, vi } from 'vitest'

// A session check-in names what changed on its page: a field it does not name
// keeps what is stored, whichever page stored it. Run against a real Postgres,
// because the write asks whether the check-in it was worked out from still stands.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))

import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events, users } from '@/db/schema'
import { everyChange } from '@/lib/check-in-merge'
import type { CheckInResult, CheckInResults, SessionItem } from '@/lib/schemas/session-plan'
import { saveCheckInChanges } from '@/server/actions/check-ins'
import { CHECK_IN_GONE_ERROR } from '@/lib/refusals'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '77000000-0000-4000-8000-000000000921'
const GYM = '77000000-0000-4000-8000-000000000931'
const START = new Date('2026-12-07T12:00:00Z')
const END = new Date('2026-12-07T13:00:00Z')

const item = (id: string, dose: SessionItem['dose']): SessionItem => ({
  id,
  name: `Made-up ${id}`,
  dose,
  cues: [],
})
const SQUAT = item('squat', { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 60 })
const RUN = item('run', { kind: 'duration', minutes: 20 })
const ROW = item('row', { kind: 'duration', minutes: 10 })

const squat = (reps: number[], more: Partial<CheckInResult> = {}): CheckInResult => ({
  itemId: 'squat',
  status: 'done',
  actual: { kind: 'sets', reps, weight: '20 kg' },
  ...more,
})
const run = (minutes: number, more: Partial<CheckInResult> = {}): CheckInResult => ({
  itemId: 'run',
  status: 'done',
  actual: { kind: 'duration', minutes },
  ...more,
})
const NO_RUN: CheckInResult = { itemId: 'run', status: 'skipped' }
const NO_SQUAT: CheckInResult = { itemId: 'squat', status: 'skipped' }
const ROWED: CheckInResult = {
  itemId: 'row',
  status: 'done',
  actual: { kind: 'duration', minutes: 10 },
}

interface Stored {
  readonly routeId: string | null
  readonly results: unknown
  readonly status: string
}

async function stored(): Promise<Stored> {
  const [row] = await db
    .select({ routeId: checkIns.routeId, results: checkIns.results, status: events.status })
    .from(events)
    .innerJoin(checkIns, eq(checkIns.eventId, events.id))
    .where(eq(events.id, GYM))
  return row!
}

type Fields = Readonly<Record<string, readonly string[]>>

/** A page's save: the results it shows, and the fields changed on it by item. */
function save(
  results: CheckInResults,
  fields: Fields | 'all',
  { routeId = 'gym', routeChanged = false } = {},
): ReturnType<typeof saveCheckInChanges> {
  const changed =
    fields === 'all'
      ? everyChange(results)
      : Object.entries(fields).map(([itemId, names]) => ({ itemId, fields: names }))
  return saveCheckInChanges({ eventId: GYM, routeId, routeChanged, results, changed })
}

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  await resetDatabase()
  await db.insert(users).values([{ id: OWNER, email: 'owner@example.com' }])
  await db.insert(events).values({
    id: GYM,
    userId: OWNER,
    title: 'Made-up gym',
    startAt: START,
    endAt: END,
    details: [
      {
        id: 'ex',
        kind: 'exercise',
        shared: false,
        plan: {
          routes: [
            { id: 'gym', name: 'Gym', items: [SQUAT, RUN] },
            { id: 'home', name: 'Home', items: [ROW] },
          ],
        },
      },
    ],
  })
})

describe('saveCheckInChanges', () => {
  it('keeps what another page stored for an item this one left alone', async () => {
    await save([squat([8, 8, 8]), NO_RUN], 'all')
    await save([squat([8, 8, 8]), run(35, { note: 'ran after all' })], 'all')

    const answer = await save([squat([8, 8, 8], { note: 'felt heavy' }), NO_RUN], {
      squat: ['note'],
    })

    const results = [squat([8, 8, 8], { note: 'felt heavy' }), run(35, { note: 'ran after all' })]
    expect(answer).toEqual({ data: { savedAt: expect.any(String), results } })
    expect((await stored()).results).toEqual(results)
  })

  it('takes the later of two changes to one field, and both of two sets', async () => {
    await save([squat([8, 8, 8]), NO_RUN], 'all')
    await save([squat([5, 8, 8]), NO_RUN], { squat: ['value0'] })
    await save([squat([6, 8, 4]), NO_RUN], { squat: ['value0', 'value2'] })
    await save([squat([8, 7, 8]), NO_RUN], { squat: ['value1'] })
    expect((await stored()).results).toEqual([squat([6, 7, 4]), NO_RUN])
  })

  it("sets the event's status from the results as they are stored", async () => {
    await save([NO_SQUAT, NO_RUN], 'all')
    expect((await stored()).status).toBe('pending')
    await save([NO_SQUAT, run(20)], { run: ['status'] })
    await save([{ ...NO_SQUAT, note: 'Knee' }, NO_RUN], { squat: ['note'] })
    expect((await stored()).status).toBe('completed')
  })

  it('refuses a route the person did not choose over another stored one', async () => {
    await save([ROWED], 'all', { routeId: 'home', routeChanged: true })
    const sent = [squat([8, 8, 8]), run(20)]

    expect(await save(sent, 'all')).toEqual({ error: CHECK_IN_GONE_ERROR })
    expect(await stored()).toMatchObject({ routeId: 'home', results: [ROWED] })

    expect(await save(sent, 'all', { routeChanged: true })).toHaveProperty('data')
    expect(await stored()).toMatchObject({ routeId: 'gym', results: sent })
  })

  it.each([
    ['of a session not checked in yet', false],
    ['over a stored check-in', true],
  ])('keeps both of two saves at once, %s', async (_label, seeded) => {
    const old = [squat([8, 8, 8]), run(20)]
    const ROUNDS = 5
    for (let round = 0; round < ROUNDS; round += 1) {
      await db.delete(checkIns).where(eq(checkIns.eventId, GYM))
      if (seeded) await save(old, 'all')
      const answers = await Promise.all([
        save([squat([5, 8, 8]), run(20)], { squat: ['value0'] }),
        save([squat([8, 8, 8]), run(35)], { run: ['value0'] }),
      ])
      for (const answer of answers) expect(answer).toHaveProperty('data')
      expect((await stored()).results).toEqual([squat([5, 8, 8]), run(35)])
    }
  })

  it('writes over stored results that cannot be read', async () => {
    await save([squat([8, 8, 8]), NO_RUN], 'all')
    await db.update(checkIns).set({ results: [{ odd: true }] as never })
    const sent = [squat([8, 8, 8]), run(20)]
    expect(await save(sent, { run: ['status'] })).toHaveProperty('data')
    expect((await stored()).results).toEqual(sent)
  })
})
