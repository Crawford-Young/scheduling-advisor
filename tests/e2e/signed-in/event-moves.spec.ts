import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  deleteUser,
  executeRaw,
  moveEventsAsApp,
  readEventTimes,
  seedNewUser,
  seedTimedEvent,
} from '../support/database'
import { SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON } from '../support/e2e-config'

// #176: the calendar's bulk move is ONE `update … from (values …)`
// statement (`moveEventRows`, src/server/event-moves.ts), so a failure part
// of the way through moves nothing. These tests run the app's own statement
// through the Neon shim against real Postgres 16: one statement is atomic in
// Postgres itself, so unlike a `db.batch` nothing here rests on Neon's
// transaction semantics.

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const BASE = new Date('2026-03-02T09:00:00.000Z')
// A row trigger that fails the statement WHILE it runs, on one row only (by
// title, so parallel specs never trip it): a real mid-statement failure.
const REFUSED_TITLE = 'Refused move (event-moves spec)'
const REFUSE_FUNCTION = 'e2e_refuse_move'
const REFUSE_TRIGGER = 'e2e_refuse_move_trigger'

function later(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms)
}

test.describe('bulk move statement (real Postgres)', () => {
  let userId = ''
  let otherId = ''

  test.beforeEach(async () => {
    test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
    userId = (await seedNewUser()).id
    otherId = (await seedNewUser()).id
  })

  test.afterEach(async () => {
    if (userId) await deleteUser(userId)
    if (otherId) await deleteUser(otherId)
  })

  test('moves every row, re-arming the reminder only where the start moved', async () => {
    const moved = await seedTimedEvent(userId, 'Run', BASE, later(BASE, HOUR_MS))
    const resized = await seedTimedEvent(userId, 'Read', BASE, later(BASE, HOUR_MS))
    const newStart = later(BASE, DAY_MS)
    const ids = await moveEventsAsApp({
      userId,
      moves: [
        {
          id: moved,
          startAt: newStart.toISOString(),
          endAt: later(newStart, HOUR_MS).toISOString(),
        },
        {
          id: resized,
          startAt: BASE.toISOString(),
          endAt: later(BASE, 2 * HOUR_MS).toISOString(),
        },
      ],
      now: new Date(),
    })
    expect([...ids].sort()).toEqual([moved, resized].sort())
    expect(await readEventTimes(moved)).toEqual({
      startAt: newStart,
      endAt: later(newStart, HOUR_MS),
      reminderSentAt: null,
    })
    // Same start (a resize): its reminder stays as it was.
    expect(await readEventTimes(resized)).toEqual({
      startAt: BASE,
      endAt: later(BASE, 2 * HOUR_MS),
      reminderSentAt: BASE,
    })
  })

  test("moves nothing when one id is another user's or missing (#247)", async () => {
    const mine = await seedTimedEvent(userId, 'Run', BASE, later(BASE, HOUR_MS))
    const theirs = await seedTimedEvent(otherId, 'Swim', BASE, later(BASE, HOUR_MS))
    const target = later(BASE, DAY_MS)
    const move = (id: string): { id: string; startAt: string; endAt: string } => ({
      id,
      startAt: target.toISOString(),
      endAt: later(target, HOUR_MS).toISOString(),
    })
    const ids = await moveEventsAsApp({
      userId,
      moves: [move(mine), move(theirs), move(randomUUID())],
      now: new Date(),
    })
    // All or nothing: the guard counts the caller's rows among the ids (#247).
    expect(ids).toEqual([])
    expect((await readEventTimes(mine))?.startAt).toEqual(BASE)
    expect((await readEventTimes(theirs))?.startAt).toEqual(BASE)
  })

  test('a row that fails mid-statement leaves every row unmoved', async () => {
    await executeRaw(
      `CREATE OR REPLACE FUNCTION ${REFUSE_FUNCTION}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.title = '${REFUSED_TITLE}' THEN RAISE EXCEPTION 'refused by the spec'; END IF;
         RETURN NEW;
       END $$`,
    )
    await executeRaw(
      `CREATE OR REPLACE TRIGGER ${REFUSE_TRIGGER} BEFORE UPDATE ON events
       FOR EACH ROW EXECUTE FUNCTION ${REFUSE_FUNCTION}()`,
    )
    try {
      const first = await seedTimedEvent(userId, 'Run', BASE, later(BASE, HOUR_MS))
      const second = await seedTimedEvent(userId, 'Read', BASE, later(BASE, HOUR_MS))
      const refused = await seedTimedEvent(userId, REFUSED_TITLE, BASE, later(BASE, HOUR_MS))
      const target = later(BASE, DAY_MS)
      const move = (id: string): { id: string; startAt: string; endAt: string } => ({
        id,
        startAt: target.toISOString(),
        endAt: later(target, HOUR_MS).toISOString(),
      })
      const write = moveEventsAsApp({
        userId,
        moves: [move(first), move(refused), move(second)],
        now: new Date(),
      })
      await expect(write).rejects.toThrow()
      for (const id of [first, second, refused]) {
        expect(await readEventTimes(id)).toEqual({
          startAt: BASE,
          endAt: later(BASE, HOUR_MS),
          reminderSentAt: BASE,
        })
      }
    } finally {
      await executeRaw(`DROP TRIGGER IF EXISTS ${REFUSE_TRIGGER} ON events`)
      await executeRaw(`DROP FUNCTION IF EXISTS ${REFUSE_FUNCTION}()`)
    }
  })
})
