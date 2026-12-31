// What each of the person's write paths stores about the sharing chosen for a
// session of an imported series (cybond-specs#64), against a real Postgres
// (`just integration`). The store is read with plain SQL. Google's REST reads
// and the signed-in session are the only fakes. Every series runs in New York,
// where 09:00 in January is 14:00 UTC.
import { and, eq, ne, sql } from 'drizzle-orm'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { auth } from '@/auth'
import { db } from '@/db'
import {
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  sessionSharingChoices,
  users,
} from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { keptPrivate } from '@/lib/changed-sharing'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { editEvents, moveEvents } from '@/server/actions/event-bulk'
import { confirmChatAction, eventVersion, readChatTarget } from '@/server/chat-action-writes'
import { updateEventFor } from '@/server/core/events'
import { createSeriesFor } from '@/server/core/series'
import { keepPrivateOffers } from '@/server/core/sharing-choices'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { disconnectImport, setImportCalendarSelected } from '@/server/google-import/manage'
import {
  at,
  beforeRequest,
  choices,
  clock,
  closed,
  createOwner,
  edit,
  exception,
  fill,
  hide,
  HOUR,
  importShared,
  instant,
  master,
  MO,
  NEW_YORK,
  NOTE,
  OWNER,
  remove,
  reset,
  restoreFetch,
  rowOn,
  RULE,
  saveSeries,
  show,
  sync,
  TH,
  TU,
  upcoming,
  WE,
  weekly,
  type Choice,
} from './session-sharing-fixture'

const FIRST = '2027-01-12'
const HIDDEN = '2027-01-19'

/** 09:00 New York on a January or February date, as the store writes an instant. */
const nineOn = (date: string): string => `${date}T14:00:00Z`

/** The record of a session made private with its place hidden, on its rule's date. */
function record(date: string, parts: Partial<Choice> = {}): Choice {
  return {
    original: nineOn(date),
    zone: NEW_YORK,
    slot: 0,
    onRule: true,
    visibility: 'private',
    locationHidden: true,
    descriptionHidden: false,
    hiddenBlockIds: [],
    ...parts,
  }
}

async function movedFrom(id: string): Promise<string | null> {
  const result = await db.execute(sql`
    select to_char(moved_from_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "from"
    from events where id = ${id}`)
  return (result.rows[0] as { readonly from: string | null }).from
}

const times = (date: string, hour: number) => {
  const start = instant(NEW_YORK, date, hour)
  return {
    startAt: new Date(start).toISOString(),
    endAt: new Date(start + HOUR).toISOString(),
  }
}

async function change(rule = RULE): Promise<void> {
  await sync([master(rule)])
}

beforeAll(createOwner)
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
})
afterEach(restoreFetch)

describe('one session’s dialog', () => {
  it('a hide records the session’s slot, zone and the parts chosen', async () => {
    await importShared(RULE)

    await hide(HIDDEN)

    expect(await choices()).toEqual([record(HIDDEN)])
  })

  const parts: readonly (readonly [string, object, Partial<Choice>])[] = [
    ['visibility', { visibility: 'friends' }, { visibility: 'friends', locationHidden: false }],
    ['place', { locationVisible: false }, { visibility: null }],
    [
      'description',
      { descriptionVisible: false },
      { visibility: null, locationHidden: false, descriptionHidden: true },
    ],
    [
      'detail block',
      { details: [{ ...NOTE, shared: false }], detailsSharedChanged: [NOTE.id] },
      { visibility: null, locationHidden: false, hiddenBlockIds: [NOTE.id] },
    ],
  ]
  it.each(parts)('records only the %s when only it is sent', async (_, fields, chosen) => {
    await importShared(RULE)

    await edit((await rowOn(HIDDEN)).id, fields)

    expect(await choices()).toEqual([record(HIDDEN, chosen)])
  })

  it('sharing it again removes the record', async () => {
    await importShared(RULE)
    await hide(HIDDEN)

    await show(HIDDEN)

    expect(await choices()).toEqual([])
  })

  it('private made busy records busy', async () => {
    await importShared(RULE)
    await hide(HIDDEN)

    await edit((await rowOn(HIDDEN)).id, { visibility: 'busy' })

    expect(await choices()).toEqual([record(HIDDEN, { visibility: 'busy' })])
  })

  it('a level already stored, sent again, is a choice at the original slot', async () => {
    await importShared(RULE)
    await sync([exception(RULE, HIDDEN, instant(NEW_YORK, HIDDEN, 12))])

    await edit((await rowOn(HIDDEN)).id, { visibility: 'private' })

    expect(await choices()).toEqual([record(HIDDEN, { locationHidden: false })])
  })

  it('a series that was not imported records nothing', async () => {
    await reset()
    const created = await at(() =>
      createSeriesFor(OWNER, {
        title: 'Run',
        freq: 'weekly',
        weekdays: [TU],
        startMinutes: 540,
        durationMin: 60,
        timeZone: NEW_YORK,
        visibility: 'public',
      }),
    )
    expect(created).not.toHaveProperty('error')
    await fill()

    await edit((await rowOn(HIDDEN)).id, { visibility: 'private' })

    expect(await choices()).toEqual([])
  })

  it.each([
    ['title', { title: 'Mine' }],
    ['reminder', { remindMinutesBefore: 10 }],
    ['Fixed', { fixed: true }],
  ])('a save of the %s alone records nothing', async (_, fields) => {
    await importShared(RULE)
    await sync([exception(RULE, HIDDEN, instant(NEW_YORK, HIDDEN, 12))])

    await edit((await rowOn(HIDDEN)).id, fields)
    await edit((await rowOn(FIRST)).id, fields)

    expect(await choices()).toEqual([])
  })

  it('deleting the session keeps its record', async () => {
    await importShared(RULE)
    await hide(HIDDEN)

    await remove(HIDDEN)

    expect(await choices()).toEqual([record(HIDDEN)])
  })

  it('an import with a new weekday leaves the record as it was', async () => {
    await importShared(RULE)
    await hide(HIDDEN)

    await change(weekly([WE]))

    expect(await choices()).toMatchObject([record(HIDDEN)])
  })
})

describe('moving a session', () => {
  it('a drag remembers where it began, once, and records no choice', async () => {
    await importShared(RULE)
    const { id } = await rowOn(HIDDEN)
    expect(await movedFrom(id)).toBeNull()

    for (const hour of [12, 16]) {
      const moved = await at(() => moveEvents({ moves: [{ id, ...times(HIDDEN, hour) }] }))
      expect(moved).not.toHaveProperty('error')
    }

    expect(await movedFrom(id)).toBe(nineOn(HIDDEN))
    expect(await choices()).toEqual([])
  })

  it('a new time in the dialog does the same, and a later hide records that slot', async () => {
    await importShared(RULE)
    const { id } = await rowOn(HIDDEN)

    await edit(id, times(HIDDEN, 12))
    await edit(id, times('2027-01-20', 16))
    await edit(id, { visibility: 'private', locationVisible: false })

    expect(await movedFrom(id)).toBe(nineOn(HIDDEN))
    expect(await choices()).toEqual([record(HIDDEN)])
  })

  it('a title save leaves where it began unset', async () => {
    await importShared(RULE)
    const { id } = await rowOn(HIDDEN)

    await edit(id, { title: 'Mine' })

    expect(await movedFrom(id)).toBeNull()
  })
})

describe('selected sessions', () => {
  it('making them private records each, and public removes both', async () => {
    await importShared(RULE)
    const ids = [(await rowOn(FIRST)).id, (await rowOn(HIDDEN)).id]

    expect(
      await at(() => editEvents({ ids, patch: { visibility: 'private' } })),
    ).not.toHaveProperty('error')
    expect(await choices()).toEqual([
      record(FIRST, { locationHidden: false }),
      record(HIDDEN, { locationHidden: false }),
    ])

    expect(await at(() => editEvents({ ids, patch: { visibility: 'public' } }))).not.toHaveProperty(
      'error',
    )
    expect(await choices()).toEqual([])
  })

  it('a colour or Fixed change records nothing', async () => {
    await importShared(RULE)
    const ids = [(await rowOn(HIDDEN)).id]

    await at(() => editEvents({ ids, patch: { color: null, fixed: true } }))

    expect(await choices()).toEqual([])
  })
})

describe('All in series', () => {
  it('removes the record of a session it opens and keeps a stricter one', async () => {
    await importShared(RULE)
    await hide(FIRST)
    await hide(HIDDEN)
    const { id } = await rowOn(FIRST)

    const saved = await at(() =>
      updateSeriesOccurrencesFor(OWNER, {
        eventId: id,
        fields: { visibility: 'public', locationVisible: true },
        upcomingSharing: 'share',
      }),
    )

    expect(saved).not.toHaveProperty('error')
    expect(await choices()).toEqual([record(HIDDEN)])
  })

  it('keeps every record when it leaves the upcoming sessions as they are', async () => {
    await importShared(RULE)
    await hide(FIRST)
    await hide(HIDDEN)
    const before = await choices()
    const { id, level } = await rowOn(FIRST)

    const saved = await at(() =>
      updateSeriesOccurrencesFor(OWNER, {
        eventId: id,
        fields: { visibility: 'public', locationVisible: true },
      }),
    )

    expect(saved).not.toHaveProperty('error')
    expect((await rowOn(FIRST)).level).toBe(level)
    expect(before).toHaveLength(2)
    expect(await choices()).toEqual(before)
  })

  it('records nothing when it tightens', async () => {
    await importShared(RULE)
    const { id } = await rowOn(FIRST)

    const saved = await at(() =>
      updateSeriesOccurrencesFor(OWNER, { eventId: id, fields: { visibility: 'private' } }),
    )

    expect(saved).not.toHaveProperty('error')
    expect(await choices()).toEqual([])
  })
})

describe('the series page', () => {
  it('records nothing when it tightens', async () => {
    await importShared(RULE)

    expect(await saveSeries({ visibility: 'busy' })).not.toHaveProperty('error')

    expect(await choices()).toEqual([])
  })

  it('opening the series leaves the sessions set by hand, and their records', async () => {
    await importShared(RULE)
    await hide(FIRST)
    await edit((await rowOn(HIDDEN)).id, { visibility: 'friends' })
    await saveSeries({ visibility: 'friends' })

    const opened = await saveSeries({ visibility: 'public', upcomingSharing: 'share' })
    expect(opened).not.toHaveProperty('error')

    expect((await rowOn(HIDDEN)).level).toBe('friends')
    expect(await choices()).toHaveLength(2)
  })

  it('opening the series removes only the records of the sessions it opens', async () => {
    await importShared(RULE)
    await hide(FIRST)
    const { id } = await rowOn(HIDDEN)
    await edit(id, { visibility: 'friends' })
    await db.update(events).set({ sharingByHand: false }).where(eq(events.id, id))
    expect(await saveSeries({ visibility: 'friends' })).not.toHaveProperty('error')
    expect(await choices()).toHaveLength(2)

    const opened = await saveSeries({ visibility: 'public', upcomingSharing: 'share' })
    expect(opened).not.toHaveProperty('error')

    expect((await rowOn(HIDDEN)).level).toBe('public')
    expect(await choices()).toEqual([record(FIRST)])
  })
})

/** The first write of a save: every read it makes is before this. */
const writes = (statements: readonly string[]): boolean =>
  statements.some((statement) => /^(with|insert|update|delete)/i.test(statement))

describe('N6: a save that is refused records nothing', () => {
  const sharing = { visibility: 'private', locationVisible: false }

  it('the session deleted before the write', async () => {
    await importShared(RULE)
    const { id } = await rowOn(HIDDEN)
    const ran = beforeRequest(writes, () => db.delete(events).where(eq(events.id, id)))

    const saved = await at(() => updateEventFor(OWNER, { id, ...sharing }))
    restoreFetch()

    expect(ran()).toBe(true)
    expect(saved).toHaveProperty('error')
    expect(await choices()).toEqual([])
  })

  it('the session made Fixed before a write that needs it unfixed', async () => {
    await importShared(RULE)
    const { id } = await rowOn(HIDDEN)
    const ran = beforeRequest(writes, () =>
      db.update(events).set({ fixed: true }).where(eq(events.id, id)),
    )

    const saved = await at(() => updateEventFor(OWNER, { id, ...sharing }, { unlessFixed: true }))
    restoreFetch()

    expect(ran()).toBe(true)
    expect(saved).toHaveProperty('error')
    expect(await choices()).toEqual([])
  })

  it('details that changed since they were read', async () => {
    await importShared(RULE)
    const { id } = await rowOn(HIDDEN)

    const saved = await at(() => updateEventFor(OWNER, { id, ...sharing }, { ifDetails: [] }))

    expect(saved).toHaveProperty('error')
    expect(await choices()).toEqual([])
  })

  it('a new time for a Fixed session, with a sharing change beside it', async () => {
    await importShared(RULE)
    const { id } = await rowOn(HIDDEN)
    await edit(id, { fixed: true })

    const saved = await at(() => updateEventFor(OWNER, { id, ...sharing, ...times(HIDDEN, 12) }))

    expect(saved).toHaveProperty('error')
    expect(await choices()).toEqual([])
  })
})

describe('opening one of several sessions held for a choice', () => {
  async function cancelledThenWednesday(): Promise<void> {
    await importShared(RULE)
    await hide(HIDDEN)
    await sync([exception(RULE, HIDDEN, null)])
    await change(weekly([WE]))
    expect(await closed()).toEqual(['2027-01-13', '2027-01-20'])
  }

  it('N7: records the other at its own slot', async () => {
    await cancelledThenWednesday()

    await show('2027-01-20')

    expect(await choices()).toEqual([record('2027-01-13')])
  })

  it('N3: records nothing on a past or missing date', async () => {
    await cancelledThenWednesday()
    clock.now = Date.parse('2027-01-14T12:00:00Z')

    await show('2027-01-20')

    expect(await choices()).toEqual([])
    expect((await upcoming()).filter((row) => row.level !== 'public')).toEqual([])
  })

  it('records only those still to come and still there', async () => {
    await importShared(weekly([TU, TH]))
    await hide(HIDDEN)
    await remove(HIDDEN)
    await change(weekly([MO, WE]))
    expect(await closed()).toEqual(['2027-01-13', '2027-01-18', '2027-01-20', '2027-01-25'])
    await remove('2027-01-25')
    // Wednesday the 13th is past, Monday the 18th is not.
    clock.now = Date.parse('2027-01-14T12:00:00Z')

    await show('2027-01-20')

    expect(await choices()).toEqual([record('2027-01-18')])
  })
})

/** An added date of the person's own: Friday the 22nd, beside the Tuesdays. */
const EXTRA = '2027-01-22'

async function importWithExtraDate(): Promise<void> {
  await importShared(RULE)
  const item = master(RULE)
  const added = new Date(instant(NEW_YORK, EXTRA, RULE.hour)).toISOString().replace('.000Z', 'Z')
  const utc = added.replace(/[-:]/g, '')
  await sync([{ ...item, recurrence: [...item.recurrence!, `RDATE:${utc}`] }])
}

async function select(selected: boolean): Promise<void> {
  const [calendar] = await db.select().from(googleImportCalendars)
  await setImportCalendarSelected(OWNER, calendar!.calendarId, selected, new Date(clock.now))
}

describe('the slot a choice is stored at', () => {
  it('an added date is off the rule', async () => {
    await importWithExtraDate()

    await hide(EXTRA)

    expect(await choices()).toEqual([record(EXTRA, { onRule: false })])
  })

  it('an added date chosen after its calendar is deselected and selected again is on the rule', async () => {
    await importWithExtraDate()
    await select(false)
    await select(true)

    await hide(EXTRA)

    expect(await choices()).toEqual([record(EXTRA)])
  })

  it('a series whose calendar is deselected still records', async () => {
    await importShared(RULE)
    await select(false)

    await hide(HIDDEN)

    expect(await choices()).toEqual([record(HIDDEN)])
  })
})

describe('several at once', () => {
  it('selected sessions of two series record each on its own series', async () => {
    await importShared(RULE)
    await sync([{ ...master(weekly([WE])), id: 'run', iCalUID: 'run@example' }])
    const ids = [(await rowOn(HIDDEN)).id, (await rowOn('2027-01-20')).id]

    const patch = { visibility: 'private' }
    expect(await at(() => editEvents({ ids, patch }))).not.toHaveProperty('error')

    expect(await choices()).toEqual([
      record(HIDDEN, { locationHidden: false }),
      record('2027-01-20', { locationHidden: false }),
    ])
    const stored = await db.select().from(sessionSharingChoices)
    expect(new Set(stored.map(({ seriesId }) => seriesId)).size).toBe(2)
  })

  it('one part made stricter and one shared again in one save', async () => {
    await importShared(RULE)
    await hide(HIDDEN)

    await edit((await rowOn(HIDDEN)).id, { visibility: 'public', descriptionVisible: false })

    expect(await choices()).toEqual([record(HIDDEN, { visibility: null, descriptionHidden: true })])
  })

  it('a later part joins the ones already chosen', async () => {
    await importShared(RULE)
    await hide(HIDDEN)

    await edit((await rowOn(HIDDEN)).id, {
      details: [{ ...NOTE, shared: false }],
      detailsSharedChanged: [NOTE.id],
    })

    expect(await choices()).toEqual([record(HIDDEN, { hiddenBlockIds: [NOTE.id] })])
  })
})

describe('a choice another save stores meanwhile', () => {
  it('takes the stricter of each part', async () => {
    await importShared(RULE)
    const { id } = await rowOn(HIDDEN)
    const ran = beforeRequest(writes, () =>
      edit(id, {
        visibility: 'private',
        descriptionVisible: false,
        details: [{ ...NOTE, shared: false }],
        detailsSharedChanged: [NOTE.id],
      }),
    )

    await edit(id, { visibility: 'busy', locationVisible: false })
    restoreFetch()

    expect(ran()).toBe(true)
    expect(await choices()).toEqual([
      record(HIDDEN, { descriptionHidden: true, hiddenBlockIds: [NOTE.id] }),
    ])
  })

  it('is not removed by a save that shares the session again', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    const { id } = await rowOn(HIDDEN)
    const ran = beforeRequest(writes, () => edit(id, { descriptionVisible: false }))

    await edit(id, { visibility: 'public', locationVisible: true })
    restoreFetch()

    expect(ran()).toBe(true)
    expect(await choices()).toEqual([record(HIDDEN, { descriptionHidden: true })])
  })

  it('keeps its parts when a save shares one of them again', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    const { id } = await rowOn(HIDDEN)
    const ran = beforeRequest(writes, () => edit(id, { descriptionVisible: false }))

    await edit(id, { visibility: 'public' })
    restoreFetch()

    expect(ran()).toBe(true)
    expect(await choices()).toEqual([record(HIDDEN, { descriptionHidden: true })])
  })
})

describe('a plan Cy adds to a session', () => {
  const add = async (block: DetailBlock) => {
    const { id } = await rowOn(HIDDEN)
    const target = await readChatTarget(OWNER, id)
    return at(() =>
      confirmChatAction(OWNER, {
        operation: 'update',
        entityId: id,
        version: eventVersion(target!),
        changes: { addDetails: [block] },
      }),
    )
  }

  it.each([true, false])('leaves a block there as shared as it was: %s', async (shared) => {
    await importShared(RULE)
    const { id } = await rowOn(HIDDEN)
    await edit(id, { details: [{ ...NOTE, shared }], detailsSharedChanged: [NOTE.id] })
    const before = await choices()

    expect(await add({ ...NOTE, id: 'added', shared: !shared })).not.toHaveProperty('refused')
    // One with the id of a block already there is refused.
    expect(await add({ ...NOTE, shared: !shared })).toHaveProperty('refused')

    const [row] = await db.select().from(events).where(eq(events.id, id))
    expect(row!.details.map((block) => block.id)).toEqual([NOTE.id, 'added'])
    expect(row!.details[0]!.shared).toBe(shared)
    expect(await choices()).toEqual(before)
  })
})

// "Keep private" in the event dialog: a moved session stands at the import
// default with nothing chosen for it until the person presses it.
describe('keeping a moved session private', () => {
  /** A later hour on the session's own date, as Google moves one occurrence. */
  const MOVED_TO = instant(NEW_YORK, HIDDEN, 11)

  /** What the calendar sends when the dialog saves with Keep private pressed. */
  const pressed = { color: null, location: 'The pool', ...keptPrivate({ keepPrivate: true }) }

  async function importMoved(): Promise<string> {
    await reset()
    await sync([master(RULE), exception(RULE, HIDDEN, MOVED_TO)])
    return (await rowOn(HIDDEN)).id
  }

  it('is offered for the moved session only', async () => {
    const id = await importMoved()

    expect(await keepPrivateOffers(OWNER)).toEqual(new Set([id]))
  })

  it('records the choice, which holds after a retime of the series', async () => {
    const id = await importMoved()

    await edit(id, pressed)

    const chosen = record(HIDDEN, { locationHidden: false })
    expect(await choices()).toEqual([chosen])
    expect(await keepPrivateOffers(OWNER)).toEqual(new Set())

    const open = { visibility: 'public', locationVisible: true } as const
    await db.update(eventSeries).set(open).where(eq(eventSeries.userId, OWNER))
    await db
      .update(events)
      .set(open)
      .where(and(eq(events.userId, OWNER), ne(events.id, id)))
    await sync([master({ ...RULE, hour: 10 })])

    expect(await choices()).toEqual([chosen])
    // The moved session, and the one the new time places on its date.
    expect(await closed()).toEqual([`${HIDDEN} private with place`, HIDDEN])
    expect(await keepPrivateOffers(OWNER)).toEqual(new Set())
  })

  it('records a choice that holds after a disconnect that keeps events, then a retime', async () => {
    const id = await importMoved()
    await edit(id, pressed)
    const open = { visibility: 'public', locationVisible: true } as const
    await db.update(eventSeries).set(open).where(eq(eventSeries.userId, OWNER))
    await db
      .update(events)
      .set(open)
      .where(and(eq(events.userId, OWNER), ne(events.id, id)))

    await at(() => disconnectImport(OWNER, 'keep', new Date(clock.now)))
    expect(await saveSeries({ startMinutes: 15 * 60 })).not.toHaveProperty('error')

    expect(await choices()).toEqual([record(HIDDEN, { locationHidden: false })])
    expect(await closed()).toContain(HIDDEN)
    expect((await rowOn(HIDDEN)).level).toBe('private')
    expect(await keepPrivateOffers(OWNER)).toEqual(new Set())
  })

  // A link is read as this person's own: another account's link naming the
  // session makes nothing of it.
  it('is not offered on the strength of a link another account holds', async () => {
    await reset()
    await sync([master(RULE)])
    const { id } = await rowOn(HIDDEN)
    const other = '64000000-0000-4000-8000-000000000065'
    await db.insert(users).values({ id: other, email: 'pg-65@example.test', name: 'Other' })
    const calendarId = 'other@example.com'
    await db.insert(googleImportCalendars).values({
      userId: other,
      calendarId,
      summary: 'Other',
      timeZone: NEW_YORK,
      accessRole: 'owner',
      selected: true,
    })

    await db.insert(googleEventLinks).values({
      userId: other,
      calendarId,
      googleEventId: 'moved-one',
      recurringEventId: 'series-one',
      originalStartAt: new Date(nineOn(HIDDEN)),
      kind: 'override',
      eventId: id,
      etag: 'etag-1',
    })

    expect(await keepPrivateOffers(OWNER)).toEqual(new Set())
    await db.delete(users).where(eq(users.id, other))
  })

  it('a save that leaves sharing alone records nothing', async () => {
    const id = await importMoved()

    await edit(id, { color: null, location: 'The other pool', ...keptPrivate({}) })

    expect(await choices()).toEqual([])
    expect(await keepPrivateOffers(OWNER)).toEqual(new Set([id]))
  })

  it('is offered for a session the person moved', async () => {
    await reset()
    await sync([master(RULE)])
    const { id } = await rowOn(HIDDEN)

    await edit(id, times(HIDDEN, 11))

    expect(await keepPrivateOffers(OWNER)).toEqual(new Set([id]))
  })

  it('is not offered for a moved session shared more widely', async () => {
    const id = await importMoved()

    await db.update(events).set({ visibility: 'friends' }).where(eq(events.id, id))

    expect(await keepPrivateOffers(OWNER)).toEqual(new Set())
  })

  it('is still offered when only the place was chosen', async () => {
    const id = await importMoved()

    await edit(id, { locationVisible: false })

    expect(await keepPrivateOffers(OWNER)).toEqual(new Set([id]))
  })

  it('is not offered once a level was chosen before the session moved', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    const { id } = await rowOn(HIDDEN)

    await edit(id, times(HIDDEN, 11))

    expect(await keepPrivateOffers(OWNER)).toEqual(new Set())
  })

  it('is not offered for an added date, which was not moved', async () => {
    await reset()
    await importWithExtraDate()
    await db.update(events).set({ visibility: 'private' }).where(eq(events.userId, OWNER))

    expect(await keepPrivateOffers(OWNER)).toEqual(new Set())
  })

  it('is not offered in a series Google does not know', async () => {
    await reset()
    await createSeriesFor(OWNER, {
      title: 'Run',
      freq: 'weekly',
      weekdays: [TU],
      startMinutes: 9 * 60,
      durationMin: 60,
      timeZone: NEW_YORK,
    })
    await fill()
    const { id } = await rowOn(HIDDEN)

    await edit(id, times(HIDDEN, 11))

    expect(await keepPrivateOffers(OWNER)).toEqual(new Set())
  })

  it('reads only the person asked about', async () => {
    await importMoved()

    expect(await keepPrivateOffers('64000000-0000-4000-8000-000000000099')).toEqual(new Set())
  })
})
