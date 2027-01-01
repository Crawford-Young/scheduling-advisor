// A session a person hid stays hidden over several changes to its series, by
// where it last stood (cybond-specs#66), against a real Postgres (`just
// integration`) through the real sync, the person's own writes and the nightly
// fill. Only Google's REST reads are fakes.
import { sql } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { db } from '@/db'
import type { HeldDate } from '@/lib/session-sharing'
import {
  clock,
  closed,
  createOwner,
  dates,
  edit,
  exception,
  fill,
  hide,
  importShared,
  instant,
  LOS_ANGELES,
  master,
  NEW_YORK,
  NOTE,
  PARIS,
  remove,
  restoreDeleted,
  rowOn,
  type Rule,
  RULE,
  saveSeries,
  show,
  sync,
  TOKYO,
  upcoming,
  WEEK,
} from './session-sharing-fixture'

const jan = (day: number): string => `2027-01-${String(day).padStart(2, '0')}`

beforeAll(createOwner)
beforeEach(() => {
  vi.resetAllMocks()
})

function daily(zone: string, hour: number, title = 'Swim'): Rule {
  return { ...RULE, freq: 'DAILY', zone, hour, title }
}

async function storedDates(): Promise<readonly HeldDate[]> {
  const { rows } = await db.execute(sql`select held_dates as dates from session_sharing_choices`)
  return rows.flatMap(({ dates }) => dates as HeldDate[])
}

async function storeDates(dates: readonly object[]): Promise<void> {
  await db.execute(
    sql`update session_sharing_choices set held_dates = ${JSON.stringify(dates)}::jsonb`,
  )
}

interface Chain {
  readonly name: string
  readonly first: Rule
  readonly hidden: string
  /** The same moments, named by another zone: the hidden one is on `renamed` now. */
  readonly rename: Rule
  readonly renamed: string
  readonly last: Rule
  /** The dates hidden at the end: those the original start may mean, and the renamed one. */
  readonly end: readonly string[]
}

const CHAINS: readonly Chain[] = [
  {
    name: '22:00 Paris, 06:00 Tokyo, 00:00 Los Angeles',
    first: daily(PARIS, 22),
    hidden: jan(14),
    rename: daily(TOKYO, 6, 'Renamed'),
    renamed: jan(15),
    last: daily(LOS_ANGELES, 0, 'Again'),
    end: [jan(14), jan(15)],
  },
  {
    name: '23:00 New York, 13:00 Tokyo, 23:00 Los Angeles',
    first: daily(NEW_YORK, 23),
    hidden: jan(15),
    rename: daily(TOKYO, 13, 'Renamed'),
    renamed: jan(16),
    last: daily(LOS_ANGELES, 23, 'Again'),
    end: [jan(14), jan(15), jan(16)],
  },
]

type Fate = 'standing' | 'cancelled' | 'deleted'
const FATES: readonly Fate[] = ['standing', 'cancelled', 'deleted']

async function meet(fate: Fate, rule: Rule, date: string): Promise<void> {
  if (fate === 'cancelled') await sync([exception(rule, date, null)])
  if (fate === 'deleted') await remove(date, rule.zone)
}

describe.each(CHAINS)('$name', (chain) => {
  it.each(FATES)('the hidden session %s in between', async (fate) => {
    await importShared(chain.first)
    await hide(chain.hidden, chain.first.zone)
    await sync([master(chain.rename)])
    expect(await closed(chain.rename.zone)).toEqual([chain.renamed])

    await meet(fate, chain.rename, chain.renamed)
    await sync([master(chain.last)])
    expect(await closed(chain.last.zone)).toEqual(chain.end)

    clock.now += WEEK
    await fill()
    expect(await closed(chain.last.zone)).toEqual(chain.end)
  })
})

describe('one part hidden', () => {
  const [chain] = CHAINS as readonly [Chain]
  const kinds = [
    ['place', { locationVisible: false }, { location: false }],
    ['description', { descriptionVisible: false }, { description: false }],
    [
      'block',
      { details: [{ ...NOTE, shared: false }], detailsSharedChanged: [NOTE.id] },
      { note: false },
    ],
  ] as const

  it.each(kinds)('the %s stays hidden, and nothing else is', async (_, fields, hidden) => {
    await importShared(chain.first)
    await edit((await rowOn(chain.hidden, chain.first.zone)).id, fields)
    await sync([master(chain.rename)])
    await remove(chain.renamed, chain.rename.zone)
    await sync([master(chain.last)])

    const open = { level: 'public', location: true, description: true, note: true }
    expect(await rowOn(chain.renamed, chain.last.zone)).toMatchObject({ ...open, ...hidden })
    expect(await rowOn(jan(17), chain.last.zone)).toMatchObject(open)
  })
})

describe('shown again', () => {
  const [chain] = CHAINS as readonly [Chain]

  it('the hidden session after a rename: the next change hides nothing', async () => {
    await importShared(chain.first)
    await hide(chain.hidden, chain.first.zone)
    await sync([master(chain.rename)])
    await show(chain.renamed, chain.rename.zone)
    expect(await storedDates()).toEqual([])

    await sync([master(chain.last)])
    expect(await closed(chain.last.zone)).toEqual([])
  })

  it('the one where it last stood: it stays shown, and the other stays hidden', async () => {
    await importShared(chain.first)
    await hide(chain.hidden, chain.first.zone)
    await sync([master(chain.rename)])
    await remove(chain.renamed, chain.rename.zone)
    await sync([master(chain.last)])
    await show(chain.renamed, LOS_ANGELES)
    expect(await closed(LOS_ANGELES)).toEqual([chain.hidden])

    await sync([master(daily(LOS_ANGELES, 1, 'Once more'))])
    expect(await closed(LOS_ANGELES)).toEqual([chain.hidden])
  })

  it('the one on the original date: the other stays hidden by a choice of its own', async () => {
    await importShared(chain.first)
    await hide(chain.hidden, chain.first.zone)
    await sync([master(chain.rename)])
    await remove(chain.renamed, chain.rename.zone)
    await sync([master(chain.last)])
    await show(chain.hidden, LOS_ANGELES)
    expect(await closed(LOS_ANGELES)).toEqual([chain.renamed])

    await sync([master(daily(LOS_ANGELES, 1, 'Once more'))])
    expect(await closed(LOS_ANGELES)).toEqual([chain.renamed])
  })
})

describe('records', () => {
  const [chain] = CHAINS as readonly [Chain]
  const lastPlace = {
    startAt: new Date(instant(TOKYO, jan(15), 6)).toISOString(),
    timeZone: TOKYO,
    // What `hide` leaves the session.
    base: {
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: true,
      sharedBlockIds: [NOTE.id],
    },
    moved: true,
  }

  it('one stored without a last place gets it at the next change', async () => {
    await importShared(chain.first)
    await hide(chain.hidden, chain.first.zone)
    expect(await storedDates()).toEqual([])

    await sync([master(chain.rename)])
    expect(await storedDates()).toEqual([lastPlace])
  })

  it('the nightly fill stores it too, for a series changed before it was kept', async () => {
    await importShared(chain.first)
    await hide(chain.hidden, chain.first.zone)
    await sync([master(chain.rename)])
    await storeDates([])

    clock.now += WEEK
    await fill()
    expect(await storedDates()).toEqual([lastPlace])
  })

  it.each([
    ['no level', null],
    [
      'an open level',
      {
        visibility: 'public',
        locationVisible: true,
        descriptionVisible: true,
        sharedBlockIds: [NOTE.id],
      },
    ],
  ])('one whose last place carries %s is held there all the same', async (_, base) => {
    await importShared(chain.first)
    await hide(chain.hidden, chain.first.zone)
    await sync([master(chain.rename)])
    await storeDates([{ ...lastPlace, base }])
    await remove(chain.renamed, chain.rename.zone)
    await sync([master(chain.last)])

    expect(await closed(LOS_ANGELES)).toEqual(chain.end)
  })
})

describe('the person’s own changes', () => {
  it('a new hour, the session deleted first, holds it where it last stood once restored', async () => {
    const chain = CHAINS[1]!
    await importShared(chain.first)
    await hide(chain.hidden, chain.first.zone)
    await sync([master(chain.rename)])
    await sync([master(chain.last)])
    await remove(chain.renamed, chain.last.zone)

    expect(await saveSeries({ startMinutes: 22 * 60 })).not.toHaveProperty('error')

    expect(await dates(chain.last.zone)).not.toContain(chain.renamed)
    await restoreDeleted()
    expect(await closed(chain.last.zone)).toEqual(chain.end)
  })
})

describe('a series nobody changed the sharing of', () => {
  it('keeps every level over the same changes', async () => {
    for (const { first, rename, last } of CHAINS) {
      await importShared(first)
      for (const rule of [rename, last]) {
        await sync([master(rule)])
        clock.now += WEEK
        await fill()
        const rows = await upcoming()
        expect(rows.length).toBeGreaterThan(40)
        expect(await closed(rule.zone)).toEqual([])
      }
    }
  })
})
