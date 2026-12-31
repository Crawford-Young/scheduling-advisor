import { beforeEach, describe, expect, it, vi } from 'vitest'
import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

// Which weeks of a profile an event shows in. An all-day event: the server works
// out its days in the viewer's zone, and it shows in exactly the weeks those days
// fall in. A timed or busy one: every week its stored times overlap. The
// database is a list of rows here, and the query's own WHERE is run over it, so
// a row the WHERE leaves out never comes back. The week bounds are the real ones.

type Row = Record<string, unknown>
type Predicate = (row: Row) => boolean

const { table } = vi.hoisted(() => ({ table: { rows: [] as Row[], read: [] as Row[] } }))

vi.mock('@/db/schema', () => ({
  eventSeries: {},
  users: {},
  events: {
    userId: 'userId',
    startAt: 'startAt',
    endAt: 'endAt',
    allDay: 'allDay',
    visibility: 'visibility',
  },
}))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  eq:
    (col: string, val: unknown): Predicate =>
    (row) =>
      row[col] === val,
  ne:
    (col: string, val: unknown): Predicate =>
    (row) =>
      row[col] !== val,
  gt:
    (col: string, val: Date): Predicate =>
    (row) =>
      (row[col] as Date) > val,
  gte:
    (col: string, val: Date): Predicate =>
    (row) =>
      (row[col] as Date) >= val,
  lt:
    (col: string, val: Date): Predicate =>
    (row) =>
      (row[col] as Date) < val,
  isNotNull:
    (col: string): Predicate =>
    (row) =>
      row[col] !== null,
  and:
    (...all: Predicate[]): Predicate =>
    (row) =>
      all.every((one) => one(row)),
  or:
    (...any: Predicate[]): Predicate =>
    (row) =>
      any.some((one) => one(row)),
  ilike: vi.fn(),
}))
vi.mock('@/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async (matches: Predicate) => {
          table.read = table.rows.filter(matches)
          return table.read
        },
      }),
    }),
  },
}))
vi.mock('@/server/queries/friends', () => ({ getFriendshipBetween: vi.fn() }))

import { getFriendshipBetween } from '@/server/queries/friends'
import { getFriendPreviewWeekEvents, getProfileWeekEvents } from './profile'

const OWNER = 'owner-1'
const VIEWER = 'viewer-9'
const LAST_WEEK = '2026-01-11'
const THIS_WEEK = '2026-01-18'
const NEXT_WEEK = '2026-01-25'
const WEEKS = [LAST_WEEK, THIS_WEEK, NEXT_WEEK]

beforeEach(() => {
  table.rows = []
  table.read = []
  vi.mocked(getFriendshipBetween).mockResolvedValue({ status: 'accepted' } as never)
})

function rowOf(startAt: Date, endAt: Date, extra: Row = {}): Row {
  return {
    id: 'evt-1',
    userId: OWNER,
    title: 'Birthday',
    description: null,
    location: null,
    locationVisible: false,
    descriptionVisible: false,
    details: [],
    status: 'pending',
    color: null,
    visibility: 'friends',
    allDay: true,
    startAt,
    endAt,
    ...extra,
  }
}

/** An all-day row as it is stored: the first day's 00:00 to the last day's 23:59 in `zone`. */
function madeIn(zone: string, date: string, days = 1, extra: Row = {}): Row {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  return rowOf(
    wallClockToUtc(zone, year, month - 1, day, 0, 0, 0, 0),
    wallClockToUtc(zone, year, month - 1, day + days - 1, 23, 59, 0, 0),
    extra,
  )
}

function wall(zone: string, date: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  const at = zonedWallClock(zone, date)
  return `${at.year}-${two(at.month + 1)}-${two(at.day)} ${two(at.hour)}:${two(at.minute)}`
}

/** Each week the friend sees the event in, with the days it is sent as in their zone. */
async function seenIn(zone: string, weeks = WEEKS): Promise<Record<string, string>> {
  const seen: Record<string, string> = {}
  for (const week of weeks) {
    const sent = await getProfileWeekEvents(VIEWER, OWNER, week, zone)
    expect(await getFriendPreviewWeekEvents(OWNER, week, zone)).toEqual(sent)
    for (const { startAt, endAt } of sent) {
      seen[week] = `${wall(zone, startAt)} to ${wall(zone, endAt)}`
    }
  }
  return seen
}

describe('an all-day event at the edge of a week', () => {
  it.each([
    ['a Sunday made one hour east', 'Europe/Paris', 'Europe/London', '2026-01-18'],
    ['a Sunday made one hour west', 'Europe/London', 'Europe/Paris', '2026-01-18'],
    ['a Sunday made five hours east', 'Europe/London', 'America/New_York', '2026-01-18'],
  ])('shows %s in the week that Sunday starts', async (_, made, here, day) => {
    table.rows = [madeIn(made, day)]

    expect(await seenIn(here)).toEqual({ [THIS_WEEK]: `${day} 00:00 to ${day} 23:59` })
  })

  it.each([
    ['a Saturday made one hour east', 'Europe/Paris', 'Europe/London'],
    ['a Saturday made one hour west', 'Europe/London', 'Europe/Paris'],
  ])('shows %s in the week that Saturday ends', async (_, made, here) => {
    table.rows = [madeIn(made, '2026-01-24')]

    expect(await seenIn(here)).toEqual({ [THIS_WEEK]: '2026-01-24 00:00 to 2026-01-24 23:59' })
  })

  it('shows three days from a Sunday whole, in one week', async () => {
    table.rows = [madeIn('Europe/Paris', '2026-01-18', 3)]

    expect(await seenIn('Europe/London')).toEqual({
      [THIS_WEEK]: '2026-01-18 00:00 to 2026-01-20 23:59',
    })
  })

  it('shows a Saturday made seventeen hours west in the week that Saturday ends', async () => {
    table.rows = [madeIn('America/Los_Angeles', '2026-01-17')]

    expect(await seenIn('Asia/Tokyo')).toEqual({
      [LAST_WEEK]: '2026-01-17 00:00 to 2026-01-17 23:59',
    })
  })

  it('shows days that run past a Saturday in both weeks they fall in', async () => {
    table.rows = [madeIn('Europe/Paris', '2026-01-23', 4)]

    const days = '2026-01-23 00:00 to 2026-01-26 23:59'
    expect(await seenIn('Europe/London')).toEqual({ [THIS_WEEK]: days, [NEXT_WEEK]: days })
  })

  it('shows a stay longer than a week in every week it covers', async () => {
    table.rows = [madeIn('Europe/Paris', '2026-01-15', 14)]

    const days = '2026-01-15 00:00 to 2026-01-28 23:59'
    expect(await seenIn('Europe/London')).toEqual({
      [LAST_WEEK]: days,
      [THIS_WEEK]: days,
      [NEXT_WEEK]: days,
    })
  })

  it('keeps to its day in a week the clocks change', async () => {
    // Both edges of London's 29 March week and its 25 October week, made one hour east.
    const weeks = [
      '2026-03-22',
      '2026-03-29',
      '2026-04-05',
      '2026-10-18',
      '2026-10-25',
      '2026-11-01',
    ]
    for (const [day, week] of [
      ['2026-03-29', '2026-03-29'],
      ['2026-04-04', '2026-03-29'],
      ['2026-10-25', '2026-10-25'],
      ['2026-10-31', '2026-10-25'],
    ] as const) {
      table.rows = [madeIn('Europe/Paris', day)]
      expect(await seenIn('Europe/London', weeks)).toEqual({
        [week]: `${day} 00:00 to ${day} 23:59`,
      })
    }
  })

  it('shows every day in one week only, whatever zone it was made in', async () => {
    const zones = [
      'Pacific/Kiritimati',
      'Asia/Tokyo',
      'Europe/Paris',
      'America/Los_Angeles',
      'Pacific/Pago_Pago',
    ]
    const days = ['2026-01-17', '2026-01-18', '2026-01-24', '2026-01-25']
    const weeks = ['2026-01-04', ...WEEKS, '2026-02-01']
    for (const made of zones) {
      for (const here of zones) {
        for (const day of days) {
          table.rows = [madeIn(made, day)]
          expect(Object.keys(await seenIn(here, weeks)), `${made} to ${here}, ${day}`).toHaveLength(
            1,
          )
        }
      }
    }
  })

  it('shows a row that holds clock times on its own day', async () => {
    table.rows = [rowOf(new Date('2026-01-24T15:00:00Z'), new Date('2026-01-24T16:00:00Z'))]

    expect(await seenIn('Europe/London')).toEqual({
      [THIS_WEEK]: '2026-01-24 00:00 to 2026-01-24 23:59',
    })
  })

  it("gives the owner's own page the same days", async () => {
    table.rows = [madeIn('Europe/Paris', '2026-01-18', 1, { visibility: 'private' })]

    const [mine] = await getProfileWeekEvents(OWNER, OWNER, THIS_WEEK, 'Europe/London')
    expect(mine).toMatchObject({
      startAt: new Date('2026-01-18T00:00:00Z'),
      endAt: new Date('2026-01-18T23:59:00Z'),
    })
  })

  it('sends only times in the viewer zone', async () => {
    const row = madeIn('Asia/Kathmandu', '2026-01-21')
    table.rows = [row]

    const sent = JSON.stringify(
      await getProfileWeekEvents(VIEWER, OWNER, THIS_WEEK, 'Europe/London'),
    )
    expect(sent).toContain('2026-01-21T00:00:00.000Z')
    expect(sent).not.toContain((row.startAt as Date).toISOString())
    expect(sent).not.toContain((row.endAt as Date).toISOString())
  })
})

describe('rows the wider all-day window leaves alone', () => {
  // Paris's Sunday starts on London's Saturday, so its stored times touch both weeks.
  it.each([
    ['busy', 'accepted'],
    ['busy', 'pending'],
    ['friends', 'pending'],
  ])('keeps a %s row by its stored times, sent as stored (%s)', async (visibility, status) => {
    vi.mocked(getFriendshipBetween).mockResolvedValue({ status } as never)
    const row = madeIn('Europe/Paris', '2026-01-18', 1, { visibility })
    table.rows = [row]

    const busy = { kind: 'busy', id: 'evt-1', startAt: row.startAt, endAt: row.endAt }
    expect(await getProfileWeekEvents(VIEWER, OWNER, LAST_WEEK, 'Europe/London')).toEqual([busy])
    expect(await getProfileWeekEvents(VIEWER, OWNER, THIS_WEEK, 'Europe/London')).toEqual([busy])
    expect(await getProfileWeekEvents(VIEWER, OWNER, NEXT_WEEK, 'Europe/London')).toEqual([])
  })

  it('never reads a busy row that lies outside the week but near it', async () => {
    table.rows = ['2026-01-17', '2026-01-25'].map((day) =>
      madeIn('Europe/London', day, 1, { visibility: 'busy' }),
    )

    expect(await getProfileWeekEvents(VIEWER, OWNER, THIS_WEEK, 'Europe/London')).toEqual([])
    expect(table.read).toEqual([])
  })

  it('never reads a private row, in the week or just outside it', async () => {
    table.rows = ['2026-01-17', '2026-01-18', '2026-01-21', '2026-01-24', '2026-01-25'].map((day) =>
      madeIn('Europe/Paris', day, 1, { visibility: 'private' }),
    )

    for (const week of WEEKS) {
      expect(await getProfileWeekEvents(VIEWER, OWNER, week, 'Europe/London')).toEqual([])
      expect(table.read).toEqual([])
      expect(await getFriendPreviewWeekEvents(OWNER, week, 'Europe/London')).toEqual([])
      expect(table.read).toEqual([])
    }
  })

  it("never reads another person's row", async () => {
    table.rows = [madeIn('Europe/Paris', '2026-01-18', 1, { userId: 'someone-else' })]

    expect(await getProfileWeekEvents(VIEWER, OWNER, THIS_WEEK, 'Europe/London')).toEqual([])
    expect(table.read).toEqual([])
  })
})

describe('a timed event at the edge of a week', () => {
  // Midnight in London in January is midnight UTC.
  const WEEK_START = new Date('2026-01-18T00:00:00Z')
  const WEEK_END = new Date('2026-01-25T00:00:00Z')
  const at = (iso: string): Date => new Date(`2026-01-${iso}:00Z`)
  const HIDDEN = null
  type Shape = 'public' | 'busy' | typeof HIDDEN

  const readers = {
    owner: () => getProfileWeekEvents(OWNER, OWNER, THIS_WEEK, 'Europe/London'),
    friend: () => getProfileWeekEvents(VIEWER, OWNER, THIS_WEEK, 'Europe/London'),
    'non-friend': () => {
      vi.mocked(getFriendshipBetween).mockResolvedValue(null)
      return getProfileWeekEvents(VIEWER, OWNER, THIS_WEEK, 'Europe/London')
    },
    'friend preview': () => getFriendPreviewWeekEvents(OWNER, THIS_WEEK, 'Europe/London'),
  } as const
  const shapes: Record<keyof typeof readers, Record<string, Shape>> = {
    owner: { public: 'public', friends: 'public', busy: 'public', private: 'public' },
    friend: { public: 'public', friends: 'public', busy: 'busy', private: HIDDEN },
    'non-friend': { public: 'public', friends: 'busy', busy: 'busy', private: HIDDEN },
    'friend preview': { public: 'public', friends: 'public', busy: 'busy', private: HIDDEN },
  }
  const cases = (Object.keys(readers) as (keyof typeof readers)[]).flatMap((who) =>
    Object.entries(shapes[who]).map(([level, shape]) => ({ who, level, shape })),
  )

  const IN = [
    ['runs in from the week before', at('17T22:00'), at('18T07:00')],
    ['ends a minute into the week', at('16T10:00'), at('18T00:01')],
    ['covers the whole week', at('10T10:00'), at('28T10:00')],
    ['runs out into the week after', at('24T23:00'), at('25T23:00')],
    ['has no length at the first instant', WEEK_START, WEEK_START],
  ] as const
  const OUT = [
    ['ends exactly at the start', at('17T22:00'), WEEK_START],
    ['starts exactly at the end', WEEK_END, at('25T01:00')],
    ['has no length just before the start', at('17T23:59'), at('17T23:59')],
  ] as const

  it.each(cases)('shows $who a $level row by overlap, as $shape', async ({ who, level, shape }) => {
    for (const [what, startAt, endAt] of IN) {
      table.rows = [rowOf(startAt, endAt, { allDay: false, visibility: level })]
      const sent = await readers[who]()
      if (shape === HIDDEN) {
        expect(sent, what).toEqual([])
        expect(table.read, what).toEqual([])
      } else if (shape === 'busy') {
        // Exactly these fields: no title, and nothing else of the row.
        expect(sent, what).toEqual([{ kind: 'busy', id: 'evt-1', startAt, endAt }])
      } else {
        expect(sent, what).toEqual([
          expect.objectContaining({ kind: 'public', title: 'Birthday', startAt, endAt }),
        ])
      }
    }
    for (const [what, startAt, endAt] of OUT) {
      table.rows = [rowOf(startAt, endAt, { allDay: false, visibility: level })]
      expect(await readers[who](), what).toEqual([])
      expect(table.read, what).toEqual([])
    }
  })
})
