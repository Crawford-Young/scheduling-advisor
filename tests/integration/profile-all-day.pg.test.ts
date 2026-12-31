import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The profile week's edges against a real Postgres: which all-day, timed and busy
// rows the WHERE reads around a week. All-day days are worked out after it
// (`src/lib/all-day-span.test.ts`, `src/server/queries/profile-all-day.test.ts`).

vi.mock('server-only', () => ({}))

import { db } from '@/db'
import { events, friendships, users } from '@/db/schema'
import { getFriendPreviewWeekEvents, getProfileWeekEvents } from '@/server/queries/profile'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '67000000-0000-4000-8000-000000000067'
const FRIEND = '68000000-0000-4000-8000-000000000068'
const STRANGER = '69000000-0000-4000-8000-000000000069'
const ZONE = 'Europe/London'
const WEEK = '2026-01-18'
const WEEK_BEFORE = '2026-01-11'

// Sunday 18 January, all day, made in Paris: it starts on London's Saturday.
const PARIS_SUNDAY = {
  startAt: new Date('2026-01-17T23:00:00Z'),
  endAt: new Date('2026-01-18T22:59:00Z'),
}
const LONDON_SUNDAY = {
  startAt: new Date('2026-01-18T00:00:00Z'),
  endAt: new Date('2026-01-18T23:59:00Z'),
}

type Level = 'public' | 'friends' | 'busy' | 'private'

async function addRow(title: Level | 'timed', extra: object = {}): Promise<void> {
  const visibility = title === 'timed' ? 'public' : title
  await db
    .insert(events)
    .values({ userId: OWNER, title, visibility, allDay: true, ...PARIS_SUNDAY, ...extra })
}

const titles = (week: Awaited<ReturnType<typeof getProfileWeekEvents>>): string[] =>
  week.map((event) => (event.kind === 'public' ? event.title : 'Busy')).sort()

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-days-1@example.test', name: 'Owner', username: 'pg_days_1' },
    { id: FRIEND, email: 'pg-days-2@example.test', name: 'Friend', username: 'pg_days_2' },
    { id: STRANGER, email: 'pg-days-3@example.test', name: 'Other', username: 'pg_days_3' },
  ])
  await db
    .insert(friendships)
    .values({ requesterId: OWNER, addresseeId: FRIEND, status: 'accepted' })
})

beforeEach(async () => {
  await db.delete(events)
})

describe('all-day rows around a profile week', () => {
  beforeEach(async () => {
    for (const level of ['public', 'friends', 'busy', 'private'] as const) await addRow(level)
    await addRow('timed', { allDay: false })
  })

  it('reads the ones shown in full into the week their days fall in', async () => {
    const seen = await getProfileWeekEvents(FRIEND, OWNER, WEEK, ZONE)

    expect(titles(seen)).toEqual(['Busy', 'friends', 'public', 'timed'])
    for (const event of seen) {
      const inFull = event.kind === 'public' && event.allDay
      expect(event).toMatchObject(inFull ? LONDON_SUNDAY : PARIS_SUNDAY)
    }
    expect(titles(await getProfileWeekEvents(STRANGER, OWNER, WEEK, ZONE))).toEqual([
      'Busy',
      'Busy',
      'public',
      'timed',
    ])
    expect(titles(await getProfileWeekEvents(OWNER, OWNER, WEEK, ZONE))).toEqual([
      'busy',
      'friends',
      'private',
      'public',
      'timed',
    ])
  })

  it('keeps timed and busy rows in the week of their stored start too', async () => {
    const seen = await getProfileWeekEvents(FRIEND, OWNER, WEEK_BEFORE, ZONE)

    expect(titles(seen)).toEqual(['Busy', 'timed'])
    for (const event of seen) expect(event).toMatchObject(PARIS_SUNDAY)
    expect(titles(await getProfileWeekEvents(STRANGER, OWNER, WEEK_BEFORE, ZONE))).toEqual([
      'Busy',
      'Busy',
      'timed',
    ])
  })

  it('gives the owner the same preview as the friend sees', async () => {
    for (const week of [WEEK_BEFORE, WEEK]) {
      const byId = (a: { id: string }, b: { id: string }): number => a.id.localeCompare(b.id)
      expect([...(await getFriendPreviewWeekEvents(OWNER, week, ZONE))].sort(byId)).toEqual(
        [...(await getProfileWeekEvents(FRIEND, OWNER, week, ZONE))].sort(byId),
      )
    }
  })
})

it('reads a stay that covers the whole week from days before it', async () => {
  await addRow('friends', {
    startAt: new Date('2026-01-09T23:00:00Z'),
    endAt: new Date('2026-01-28T22:59:00Z'),
  })

  expect(await getProfileWeekEvents(FRIEND, OWNER, WEEK, ZONE)).toEqual([
    expect.objectContaining({
      startAt: new Date('2026-01-10T00:00:00Z'),
      endAt: new Date('2026-01-28T23:59:00Z'),
    }),
  ])
})

describe.each(['public', 'friends', 'busy', 'private'] as const)(
  'a timed %s row at the start of a profile week',
  (level) => {
    const WEEK_START = new Date('2026-01-18T00:00:00Z')
    const RUNS_IN = {
      startAt: new Date('2026-01-17T22:00:00Z'),
      endAt: new Date('2026-01-18T07:00:00Z'),
    }
    const inFull = expect.objectContaining({ kind: 'public', title: level, ...RUNS_IN })
    // Exactly these fields, so no title.
    const busy = { kind: 'busy', id: expect.any(String), ...RUNS_IN }
    const seenBy = {
      public: { friend: [inFull], stranger: [inFull] },
      friends: { friend: [inFull], stranger: [busy] },
      busy: { friend: [busy], stranger: [busy] },
      private: { friend: [], stranger: [] },
    }[level]

    it('is read when it runs in from the week before', async () => {
      await addRow(level, { allDay: false, ...RUNS_IN })

      expect(await getProfileWeekEvents(OWNER, OWNER, WEEK, ZONE)).toEqual([inFull])
      expect(await getProfileWeekEvents(FRIEND, OWNER, WEEK, ZONE)).toEqual(seenBy.friend)
      expect(await getFriendPreviewWeekEvents(OWNER, WEEK, ZONE)).toEqual(seenBy.friend)
      expect(await getProfileWeekEvents(STRANGER, OWNER, WEEK, ZONE)).toEqual(seenBy.stranger)
    })

    it('is left out when it ends exactly as the week starts', async () => {
      await addRow(level, { allDay: false, ...RUNS_IN, endAt: WEEK_START })

      for (const viewer of [OWNER, FRIEND, STRANGER]) {
        expect(await getProfileWeekEvents(viewer, OWNER, WEEK, ZONE)).toEqual([])
      }
      expect(await getFriendPreviewWeekEvents(OWNER, WEEK, ZONE)).toEqual([])
    })
  },
)
