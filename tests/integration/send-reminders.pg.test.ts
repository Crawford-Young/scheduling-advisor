import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

// The reminder push sender (cybond-specs#5) against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). The push
// service and Redis are fakes: nothing here reaches the network.

const sendPush = vi.hoisted(() => vi.fn())
const store = vi.hoisted(() => new Map<string, unknown>())
const noteReminderActivity = vi.hoisted(() => vi.fn())

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/services', () => ({ getNotificationService: async () => ({ sendPush }) }))
vi.mock('@/lib/redis', () => ({
  noteReminderActivity,
  redis: {
    mget: async (...keys: string[]) => keys.map((key) => store.get(key) ?? null),
    set: async (key: string, value: unknown) => store.set(key, value),
  },
}))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { calendarPrefs, checkIns, events, pushSubscriptions, users } from '@/db/schema'
import { isReminderDue } from '@/lib/session-reminders'
import { updateEventFor } from '@/server/core/events'
import {
  REMINDER_BATCH_SIZE,
  REMINDER_CUTOFF_MINUTES,
  claimDueReminders,
  nextReminderDue,
  releaseReminders,
  standingSends,
} from '@/server/cron/reminder-claims'
import { NEXT_DUE_KEY } from '@/server/cron/reminder-gate'
import { SEND_CONCURRENCY, SNAPSHOT_MAX_AGE_MS, sendReminders } from '@/server/cron/send-reminders'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch, statementsOf } from './support/race'

const OWNER = '5c000000-0000-4000-8000-00000000005c'
const OTHER = '5d000000-0000-4000-8000-00000000005d'
const MS_PER_MINUTE = 60_000
const LEAD = 10
const DURATION_MIN = 45
const LOCK_HELD_S = 2
const CLAIM = 'update "events" set "reminder_sent_at"'
/** Only the claim asks what its owner wants; a release starts the same way. */
const CLAIM_ONLY = '"calendar_prefs"'

type EventValues = Partial<typeof events.$inferInsert>

function minutesFromNow(minutes: number): Date {
  return new Date(Date.now() + minutes * MS_PER_MINUTE)
}

async function seedEvent(values: EventValues = {}): Promise<string> {
  const startAt = values.startAt === undefined ? minutesFromNow(5) : values.startAt
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      title: 'Strength',
      startAt,
      endAt: startAt && new Date(startAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
      remindMinutesBefore: LEAD,
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
}

async function addDevice(userId: string, name: string): Promise<void> {
  await db
    .insert(pushSubscriptions)
    .values({ userId, endpoint: `https://push.test/${name}`, p256dh: 'p', auth: 'a' })
}

async function sentAt(id: string): Promise<Date | null> {
  const [row] = await db.select({ at: events.reminderSentAt }).from(events).where(eq(events.id, id))
  return row!.at
}

/** The event id (the tag) of every push the fake service was handed, in order. */
function pushedIds(): readonly string[] {
  return sendPush.mock.calls.map(([, payload]) => (payload as { tag: string }).tag)
}

function status(statusCode: number): Error {
  return Object.assign(new Error('refused'), { statusCode })
}

/**
 * Postgres commits each kind of statement asked for, once, but its answer is
 * lost; `meanwhile` runs right after, on the plain fetch.
 */
function loseAnswers(
  kinds: readonly ('claim' | 'release')[],
  meanwhile: () => Promise<unknown> = async () => {},
): () => boolean {
  const left = new Set(kinds)
  const plainFetch = globalThis.fetch
  const losing: typeof fetch = async (input, init) => {
    const [statement = ''] = statementsOf(init)
    const kind = statement.includes(CLAIM_ONLY) ? 'claim' : 'release'
    const answer = await plainFetch(input, init)
    if (!statement.startsWith(CLAIM) || !left.delete(kind)) return answer
    expect(answer.ok).toBe(true)
    if (left.size === 0) {
      globalThis.fetch = plainFetch
      await meanwhile()
    }
    throw new TypeError('fetch failed')
  }
  globalThis.fetch = losing
  return () => left.size === 0
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  sendPush.mockReset().mockResolvedValue('sent')
  noteReminderActivity.mockReset().mockResolvedValue(undefined)
  store.clear()
  await db.delete(users)
  await db.insert(users).values([
    { id: OWNER, email: 'owner@example.test', name: 'Owner', timezone: 'Asia/Tokyo' },
    { id: OTHER, email: 'other@example.test', name: 'Other' },
  ])
  await db.insert(calendarPrefs).values([
    { userId: OWNER, remindersEnabled: true, use24h: true },
    { userId: OTHER, remindersEnabled: true },
  ])
  await addDevice(OWNER, 'owner-phone')
  await addDevice(OTHER, 'other-phone')
})

afterEach(() => {
  vi.useRealTimers()
  restoreFetch()
})

describe('sendReminders against Postgres', () => {
  it("sends each person's due event to their own devices only, once", async () => {
    await addDevice(OWNER, 'owner-laptop')
    const own = await seedEvent({ startAt: new Date(Date.now() + 4.5 * MS_PER_MINUTE) })
    const others = await seedEvent({ userId: OTHER, title: 'Reading' })

    await expect(sendReminders()).resolves.toMatchObject({ queried: 1, claimed: 2, sent: 3 })

    const sends = sendPush.mock.calls.map(([device, payload]) => [
      (device as { endpoint: string }).endpoint,
      (payload as { tag: string }).tag,
    ])
    expect(sends).toHaveLength(3)
    expect(sends).toEqual(
      expect.arrayContaining([
        ['https://push.test/owner-phone', own],
        ['https://push.test/owner-laptop', own],
        ['https://push.test/other-phone', others],
      ]),
    )
    const payloads = sendPush.mock.calls.map(([, payload]) => payload as Record<string, string>)
    expect(payloads.find((p) => p.tag === own)).toEqual({
      title: 'Strength',
      body: expect.stringMatching(/^Starts at \d\d:\d\d$/) as string,
      url: `/sessions/${own}`,
      tag: own,
    })
    expect(payloads.find((p) => p.tag === others)?.body).toBe('Starts in 5 minutes')

    store.clear()
    await expect(sendReminders()).resolves.toMatchObject({ queried: 1, claimed: 0, sent: 0 })
    expect(sendPush).toHaveBeenCalledTimes(3)
  })

  it.each<[string, EventValues]>([
    ['a completed session', { status: 'completed' }],
    ['an all-day event', { allDay: true }],
    ['an event with no time', { startAt: null, endAt: null }],
    ['an event with no lead time', { remindMinutesBefore: null }],
    ['a window that has not opened', { startAt: minutesFromNow(LEAD + 2) }],
    ['an event already reminded', { reminderSentAt: minutesFromNow(-1) }],
    ['an event past the cutoff', { startAt: minutesFromNow(-REMINDER_CUTOFF_MINUTES - 1) }],
    [
      'a short event that has ended inside the cutoff',
      { startAt: minutesFromNow(-5), endAt: minutesFromNow(-1) },
    ],
  ])('leaves out %s', async (_label, values) => {
    const id = await seedEvent(values)
    const before = await sentAt(id)
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0, sent: 0 })
    expect(sendPush).not.toHaveBeenCalled()
    await expect(sentAt(id)).resolves.toEqual(before)
  })

  it('leaves out an event with a check-in', async () => {
    const id = await seedEvent()
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: id, occurredAt: new Date(), results: [] })
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0 })
    await expect(sentAt(id)).resolves.toBeNull()
  })

  it('leaves out a person with Reminders off, and one with no device', async () => {
    const off = await seedEvent()
    const noDevice = await seedEvent({ userId: OTHER })
    await db
      .update(calendarPrefs)
      .set({ remindersEnabled: false })
      .where(eq(calendarPrefs.userId, OWNER))
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, OTHER))
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0 })
    await expect(sentAt(off)).resolves.toBeNull()
    await expect(sentAt(noDevice)).resolves.toBeNull()
  })

  it('still sends just inside the cutoff, keeping the push only until it', async () => {
    const id = await seedEvent({ startAt: minutesFromNow(-REMINDER_CUTOFF_MINUTES + 1) })
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1 })
    expect(pushedIds()).toEqual([id])
    const { TTL } = sendPush.mock.calls[0]?.[2] as { TTL: number }
    expect(TTL).toBeGreaterThan(0)
    expect(TTL).toBeLessThanOrEqual(60)
  })

  it('claims only rows the shared rule calls due', async () => {
    for (const minutes of [-9, -1, 0, 5, 9, 11, 30]) {
      await seedEvent({ startAt: minutesFromNow(minutes) })
    }
    const now = new Date()
    const claimed = new Set((await claimDueReminders(now)).map((row) => row.id))
    const rows = await db.select().from(events)
    expect(claimed).toEqual(
      new Set(rows.filter((row) => isReminderDue(row, now)).map((row) => row.id)),
    )
    expect(claimed.size).toBe(5)
  })

  it('takes the oldest first when more are due than one run holds', async () => {
    const [last] = await Promise.all([
      seedEvent({ startAt: minutesFromNow(9) }),
      db.insert(events).values(
        Array.from({ length: REMINDER_BATCH_SIZE }, (_, i) => ({
          userId: OWNER,
          title: `Session ${i}`,
          startAt: minutesFromNow(1 + i / REMINDER_BATCH_SIZE),
          endAt: minutesFromNow(DURATION_MIN),
          remindMinutesBefore: LEAD,
        })),
      ),
    ])
    await expect(sendReminders()).resolves.toMatchObject({ claimed: REMINDER_BATCH_SIZE })
    await expect(sentAt(last)).resolves.toBeNull()
    // The marker says the rest is due already, so the next run reads again.
    await expect(sendReminders()).resolves.toMatchObject({ queried: 1, claimed: 1 })
    expect(pushedIds().at(-1)).toBe(last)
  })
})

describe('overlapping runs', () => {
  it('never send one event twice', async () => {
    const ids = await Promise.all(Array.from({ length: 40 }, () => seedEvent()))
    const runs = await Promise.all(Array.from({ length: 4 }, () => sendReminders()))
    expect(runs.reduce((sum, run) => sum + run.claimed, 0)).toBe(ids.length)
    expect([...pushedIds()].sort()).toEqual([...ids].sort())
  })

  it('a claim that waited on the other run takes nothing once that run commits', async () => {
    const id = await seedEvent()
    // One batch is one transaction: it holds the row's lock while it sleeps.
    const other = db.batch([
      db.update(events).set({ reminderSentAt: new Date() }).where(eq(events.id, id)),
      db.execute(sql`select pg_sleep(${LOCK_HELD_S})`),
    ])
    await vi.waitFor(async () => {
      const { rows } = await db.execute(
        sql`select 1 from pg_stat_activity where wait_event = 'PgSleep'`,
      )
      expect(rows).toHaveLength(1)
    })
    const run = sendReminders()
    await vi.waitFor(async () => {
      const { rows } = await db.execute(sql`select 1 from pg_locks where not granted`)
      expect(rows).toHaveLength(1)
    })
    await other
    await expect(run).resolves.toMatchObject({ queried: 1, claimed: 0 })
    expect(sendPush).not.toHaveBeenCalled()
  })

  it('a claim takes nothing when the event moved away just before it', async () => {
    const id = await seedEvent()
    const moved = justBefore(CLAIM, () =>
      db
        .update(events)
        .set({ startAt: minutesFromNow(600), endAt: minutesFromNow(660) })
        .where(eq(events.id, id)),
    )
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0 })
    expect(moved()).toBe(true)
  })
})

describe('a slow run', () => {
  const PHONE = 'https://push.test/owner-phone'

  it("skips what was still to go once the device is another person's, and tries a new one", async () => {
    vi.useFakeTimers({ now: new Date(), toFake: ['Date'] })
    await Promise.all(Array.from({ length: SEND_CONCURRENCY + 1 }, () => seedEvent()))
    let taken: Promise<unknown> | undefined
    sendPush.mockImplementation(async () => {
      taken ??= db
        .update(pushSubscriptions)
        .set({ userId: OTHER })
        .where(eq(pushSubscriptions.endpoint, PHONE))
        .then(() => vi.setSystemTime(Date.now() + SNAPSHOT_MAX_AGE_MS + 1))
      await taken
      return 'sent'
    })
    await expect(sendReminders()).resolves.toMatchObject({
      claimed: SEND_CONCURRENCY + 1,
      sent: SEND_CONCURRENCY,
      skipped: 1,
      released: 1,
    })
    expect(sendPush).toHaveBeenCalledTimes(SEND_CONCURRENCY)

    // No device left: nothing to claim, however often a run comes by.
    store.clear()
    await expect(sendReminders()).resolves.toMatchObject({ queried: 1, claimed: 0 })
    await addDevice(OWNER, 'owner-new-phone')
    store.clear()
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1, released: 0 })
  })

  it('stops at the cutoff, even when every run skips and releases the event', async () => {
    const LAST_RUN = 20
    const base = Date.now()
    vi.useFakeTimers({ now: base, toFake: ['Date'] })
    const id = await seedEvent({ startAt: minutesFromNow(5) })
    // Between a run's reads and its first send: time passes, the device goes.
    const marker = vi.spyOn(store, 'set').mockImplementation(() => {
      vi.setSystemTime(Date.now() + SNAPSHOT_MAX_AGE_MS + 1)
      return store
    })
    onTestFinished(() => marker.mockRestore())
    const claimedAt: number[] = []
    for (let minute = 0; minute <= LAST_RUN; minute += 1) {
      vi.setSystemTime(base + minute * MS_PER_MINUTE)
      const gone = justBefore('select "events"."id", "push_subscriptions"."endpoint"', () =>
        db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, OWNER)),
      )
      const { claimed, skipped, released } = await sendReminders()
      expect({ skipped, released }).toEqual({ skipped: claimed, released: claimed })
      if (gone()) {
        claimedAt.push(minute)
        await addDevice(OWNER, 'owner-phone')
      }
    }
    // Due from the first run; the cutoff is ten minutes past the start.
    expect(claimedAt).toEqual(Array.from({ length: 5 + REMINDER_CUTOFF_MINUTES }, (_, i) => i))
    expect(sendPush).not.toHaveBeenCalled()
    await expect(sentAt(id)).resolves.toBeNull()
  })

  it('gives the claim back when Postgres fails the check and the first release', async () => {
    vi.useFakeTimers({ now: new Date(), toFake: ['Date'] })
    const id = await seedEvent()
    const marker = vi.spyOn(store, 'set').mockImplementation(() => {
      vi.setSystemTime(Date.now() + SNAPSHOT_MAX_AGE_MS + 1)
      return store
    })
    onTestFinished(() => marker.mockRestore())
    const failed: string[] = []
    const plainFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const [statement = ''] = statementsOf(init)
      const check = statement.startsWith('select "events"."id", "push_subscriptions"."endpoint"')
      if (check || (failed.length === 1 && statement.startsWith(CLAIM))) {
        failed.push(statement)
        throw new TypeError('fetch failed')
      }
      return plainFetch(input, init)
    }
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, failed: 1, released: 1 })
    expect(failed).toHaveLength(2)
    expect(sendPush).not.toHaveBeenCalled()
    await expect(sentAt(id)).resolves.toBeNull()
  })

  it.each<[string, (id: string) => Promise<unknown>]>([
    ['deleted', (id) => db.delete(events).where(eq(events.id, id))],
    ['completed', (id) => db.update(events).set({ status: 'completed' }).where(eq(events.id, id))],
    [
      'checked in',
      (id) =>
        db
          .insert(checkIns)
          .values({ userId: OWNER, eventId: id, occurredAt: new Date(), results: [] }),
    ],
    [
      'moved',
      (id) =>
        updateEventFor(OWNER, {
          id,
          startAt: minutesFromNow(8).toISOString(),
          endAt: minutesFromNow(30).toISOString(),
        }),
    ],
    [
      'left without its device',
      () => db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, PHONE)),
    ],
    [
      'one its owner turned reminders off for',
      () =>
        db
          .update(calendarPrefs)
          .set({ remindersEnabled: false })
          .where(eq(calendarPrefs.userId, OWNER)),
    ],
  ])('a send no longer stands once its event is %s', async (_label, change) => {
    const [id, kept] = [await seedEvent(), await seedEvent({ userId: OTHER })]
    const stamp = new Date()
    await claimDueReminders(stamp)
    const others = { id: kept, endpoint: 'https://push.test/other-phone' }
    const before = await standingSends([id, kept], stamp)
    expect(before).toHaveLength(2)
    expect(before).toEqual(expect.arrayContaining([{ id, endpoint: PHONE }, others]))
    await change(id)
    await expect(standingSends([id, kept], stamp)).resolves.toEqual([others])
  })
})

describe('claims after a failed send', () => {
  it('releases a claim no device got, and the next run sends it', async () => {
    const id = await seedEvent()
    sendPush.mockRejectedValueOnce(status(503))
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, failed: 1, released: 1 })
    await expect(sentAt(id)).resolves.toBeNull()

    store.delete(NEXT_DUE_KEY)
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1, released: 0 })
    await expect(sentAt(id)).resolves.not.toBeNull()
  })

  it('releases only the claim it made, whatever fraction of a second the stamp has', async () => {
    const id = await seedEvent()
    const stamp = new Date()
    await claimDueReminders(stamp)
    await expect(sentAt(id)).resolves.toEqual(stamp)
    await expect(releaseReminders([id], new Date(stamp.getTime() - 1))).resolves.toBe(0)
    await expect(releaseReminders([id], stamp)).resolves.toBe(1)
    await expect(sentAt(id)).resolves.toBeNull()
  })

  it('leaves a claim alone that a move re-armed and a newer run took', async () => {
    const id = await seedEvent()
    const stamp = new Date(Date.now() - 1000)
    await claimDueReminders(stamp)
    await updateEventFor(OWNER, {
      id,
      startAt: minutesFromNow(8).toISOString(),
      endAt: minutesFromNow(30).toISOString(),
    })
    await expect(sentAt(id)).resolves.toBeNull()
    await expect(releaseReminders([id], stamp)).resolves.toBe(0)

    const newer = new Date()
    await expect(claimDueReminders(newer)).resolves.toHaveLength(1)
    await expect(releaseReminders([id], stamp)).resolves.toBe(0)
    await expect(sentAt(id)).resolves.toEqual(newer)
  })
})

describe('an answer that never arrives', () => {
  it('gives back a claim that was committed, and nothing else; a later run sends it', async () => {
    const earlier = minutesFromNow(-1)
    const ids = [await seedEvent(), await seedEvent({ userId: OTHER })]
    const done = await seedEvent({ reminderSentAt: earlier })
    const lost = loseAnswers(['claim'])
    await expect(sendReminders()).rejects.toThrow('Failed query')
    expect(lost()).toBe(true)
    await expect(Promise.all(ids.map(sentAt))).resolves.toEqual([null, null])
    await expect(sentAt(done)).resolves.toEqual(earlier)
    expect(noteReminderActivity).toHaveBeenCalledTimes(1)
    expect(sendPush).not.toHaveBeenCalled()

    await expect(sendReminders()).resolves.toMatchObject({ claimed: 2, sent: 2 })
    expect([...pushedIds()].sort()).toEqual([...ids].sort())
  })

  it.each([
    ['of a failed send', ['release']],
    ['of a lost claim', ['claim', 'release']],
  ] as const)(
    'the second try at a release %s leaves alone what another run sent since',
    async (_label, kinds) => {
      const id = await seedEvent()
      const delivered: string[] = []
      sendPush.mockImplementation(async (_device, { tag }: { tag: string }) => {
        delivered.push(tag)
        return 'sent'
      })
      if (kinds.length === 1) sendPush.mockRejectedValueOnce(status(503))
      const lost = loseAnswers(kinds, async () => {
        store.clear()
        await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1 })
      })
      await Promise.allSettled([sendReminders()])
      expect(lost()).toBe(true)

      store.clear()
      await expect(sendReminders()).resolves.toMatchObject({ queried: 1, claimed: 0 })
      expect(delivered).toEqual([id])
    },
  )
})

describe('a moved event', () => {
  it('sends again for its new start', async () => {
    const id = await seedEvent()
    await sendReminders()
    await updateEventFor(OWNER, {
      id,
      startAt: minutesFromNow(8).toISOString(),
      endAt: minutesFromNow(30).toISOString(),
    })
    store.delete(NEXT_DUE_KEY)
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1 })
    expect(pushedIds()).toEqual([id, id])
  })
})

describe('nextReminderDue', () => {
  it('is the earliest window that opens before the marker runs out', async () => {
    const now = new Date()
    await expect(nextReminderDue(now)).resolves.toBeNull()
    await seedEvent({ startAt: minutesFromNow(200) })
    await expect(nextReminderDue(now)).resolves.toBeNull()

    // A long lead opens first, though its event starts last.
    const late = minutesFromNow(80)
    await seedEvent({ startAt: late, remindMinutesBefore: 60 })
    await seedEvent({ startAt: minutesFromNow(40), remindMinutesBefore: 10 })
    await expect(nextReminderDue(now)).resolves.toEqual(
      new Date(late.getTime() - 60 * MS_PER_MINUTE),
    )
  })

  it('leaves out a due event whose owner has Reminders off, or has no device', async () => {
    const now = new Date()
    await seedEvent()
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, OWNER))
    await expect(nextReminderDue(now)).resolves.toBeNull()

    await seedEvent({ userId: OTHER })
    await expect(nextReminderDue(now)).resolves.not.toBeNull()
    await db
      .update(calendarPrefs)
      .set({ remindersEnabled: false })
      .where(eq(calendarPrefs.userId, OTHER))
    await expect(nextReminderDue(now)).resolves.toBeNull()
  })

  it('lets a quiet run stop at Redis until then', async () => {
    await seedEvent({ startAt: minutesFromNow(25) })
    await expect(sendReminders()).resolves.toMatchObject({ queried: 1, claimed: 0 })
    await expect(sendReminders()).resolves.toMatchObject({ queried: 0, claimed: 0 })
  })
})
