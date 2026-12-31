import { describe, expect, it } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import {
  holdLateSlots,
  markEdited,
  movedBefore,
  startsBesideMoved,
  withOnlyMoved,
  type HeldSlot,
  type LateSlot,
  type MadeSession,
  type MergedSharing,
  type MovedFirst,
  type ShapedSession,
  type StandingSession,
} from '@/lib/series-merge-late'

// Which late sessions Undo of a merge brings back stricter (cybond-specs#57).
// Invented fixtures.

const ZONE = 'America/New_York'
const MONDAY = '2026-04-06T13:00:00.000Z'
const TUESDAY = '2026-04-07T13:00:00.000Z'
const NEXT_MONDAY = '2026-04-13T13:00:00.000Z'
const NEXT_TUESDAY = '2026-04-14T13:00:00.000Z'

function note(id: string, shared: boolean): DetailBlock {
  return { id, kind: 'note', text: 'Bring a mat', shared }
}

function slot(title: string, startAt: string, overrides: Partial<LateSlot> = {}): LateSlot {
  return {
    startAt: new Date(startAt),
    title,
    description: null,
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    details: [],
    ...overrides,
  }
}

/** The merged series' session for `of`, as it made it, then edited when `changes` are given. */
function made(of: LateSlot, changes?: Partial<MadeSession>): MadeSession {
  const marks = { edited: changes !== undefined, stricter: false, madeBeside: [] }
  return { ...of, seriesSlot: 0, ...marks, ...changes }
}

/** Every slot is for the series' own time of its day. */
const baseTime = (): number => 0

const NONE_MOVED: ReadonlyMap<number, MovedFirst> = new Map()

const push = slot('Push', MONDAY)
const pull = slot('Pull', TUESDAY)
const nextPush = slot('Push', NEXT_MONDAY)
const nextPull = slot('Pull', NEXT_TUESDAY)
const slots = [push, pull, nextPush, nextPull]
const others = slots.slice(1).map((each) => made(each))

const levels = (rows: readonly HeldSlot<LateSlot>[]): string[] =>
  rows.map((row) => row.slot.visibility)

describe('holdLateSlots', () => {
  it('holds nothing when nothing was edited, whatever its session shares', () => {
    const rows = slots.map((each) => ({ ...made(each), visibility: 'private' as const }))

    expect(holdLateSlots(slots, rows, ZONE, baseTime, NONE_MOVED)).toEqual(
      slots.map((each) => ({ slot: each, held: false })),
    )
  })

  it('says a slot is held though its edited session shares as much or more', () => {
    const friends = slot('Push', MONDAY, { visibility: 'friends', locationVisible: false })
    const edited = made(friends, { visibility: 'public', locationVisible: true })

    expect(holdLateSlots([friends], [edited], ZONE, baseTime, NONE_MOVED)).toEqual([
      { slot: friends, held: true },
    ])
  })

  it.each([
    [{ visibility: 'friends' }],
    [{ visibility: 'private' }],
    [{ locationVisible: false }],
    [{ descriptionVisible: false }],
  ] as const)('takes %o from the slot’s own session, and only there', (cut) => {
    const [held, ...rest] = holdLateSlots(
      slots,
      [made(push, cut), ...others],
      ZONE,
      baseTime,
      NONE_MOVED,
    )

    expect(held).toEqual({ slot: { ...push, ...cut }, held: true })
    expect(rest).toEqual(slots.slice(1).map((each) => ({ slot: each, held: false })))
  })

  it('takes a block’s Shared off by its id, the others and their content as the series has them', () => {
    const own = slot('Push', MONDAY, { details: [note('a', true), note('b', true)] })
    const edited = made(own, { details: [note('a', false), note('b', true)] })

    expect(holdLateSlots([own], [edited], ZONE, baseTime, NONE_MOVED)[0]!.slot.details).toEqual([
      note('a', false),
      note('b', true),
    ])
  })

  it('takes the strictest of all edited sessions on the slot’s local day', () => {
    const late = new Date('2026-04-07T03:30:00.000Z') // still Monday in New York
    const rows = [
      ...slots.map((each) => made(each)),
      made(push, { startAt: late, visibility: 'busy' }),
      made(push, { startAt: late, visibility: 'friends', locationVisible: false }),
    ]

    const held = holdLateSlots(slots, rows, ZONE, baseTime, NONE_MOVED)

    expect(levels(held)).toEqual(['busy', 'public', 'public', 'public'])
    expect(held[0]!.slot).toMatchObject({ locationVisible: false, descriptionVisible: true })
    // The same instant falls on Tuesday in UTC, the zone of a series without one.
    expect(levels(holdLateSlots(slots, rows, null, baseTime, NONE_MOVED))).toEqual([
      'public',
      'busy',
      'public',
      'public',
    ])
  })

  it.each([
    ['another time that day', '2026-04-06T15:00:00.000Z'],
    ['a day without a slot', '2026-04-09T13:00:00.000Z'],
    ['no time at all', null],
  ])('holds the slot left empty by one moved to %s', (_name, startAt) => {
    const moved = made(push, {
      startAt: startAt === null ? null : new Date(startAt),
      visibility: 'private',
    })

    expect(levels(holdLateSlots(slots, [moved, ...others], ZONE, baseTime, NONE_MOVED))).toEqual([
      'private',
      'public',
      'public',
      'public',
    ])
  })

  it.each([
    ['title', {}],
    ['description', { title: 'Pull', description: 'Heavy' }],
    ['blocks', { title: 'Pull', details: [note('a', true)] }],
  ])('holds both days of two swapped, told apart by %s', (_name, own) => {
    const mine = slot('Push', MONDAY, own)
    const rows = [
      made(mine, { startAt: pull.startAt, visibility: 'private' }),
      made(pull, { startAt: mine.startAt }),
      made(nextPull),
    ]

    expect(levels(holdLateSlots([mine, pull, nextPull], rows, ZONE, baseTime, NONE_MOVED))).toEqual(
      ['private', 'private', 'public'],
    )
  })

  it('holds the week left and the one landed on, when one moved by exactly a week', () => {
    const moved = made(push, { startAt: nextPush.startAt, visibility: 'private' })

    expect(levels(holdLateSlots(slots, [moved, ...others], ZONE, baseTime, NONE_MOVED))).toEqual([
      'private',
      'public',
      'private',
      'public',
    ])
  })

  it('holds a day whose session moved off, though another edited one now stands there', () => {
    const rows = [
      made(push, { startAt: new Date('2026-04-09T13:00:00.000Z'), visibility: 'private' }),
      made(nextPush, { startAt: push.startAt }),
      made(pull),
      made(nextPull),
    ]

    expect(levels(holdLateSlots(slots, rows, ZONE, baseTime, NONE_MOVED))).toEqual([
      'private',
      'public',
      'private',
      'public',
    ])
  })

  it('leaves each edited session its own day while they fill every open one', () => {
    const rows = [
      made(push, { visibility: 'private' }),
      made(pull, { locationVisible: false }),
      made(nextPush, { visibility: 'friends' }),
      made(nextPull),
    ]

    const held = holdLateSlots(slots, rows, ZONE, baseTime, NONE_MOVED)

    expect(levels(held)).toEqual(['private', 'public', 'friends', 'public'])
    expect(held.map((row) => row.slot.locationVisible)).toEqual([true, false, true, true])
  })

  it('holds a day whose session was deleted to every edited one, and no untouched day', () => {
    const rows = [made(push, { visibility: 'private' }), made(pull)]

    expect(levels(holdLateSlots(slots, rows, ZONE, baseTime, NONE_MOVED))).toEqual([
      'private',
      'public',
      'private',
      'private',
    ])
  })
})

describe('holdLateSlots where a moved session stands', () => {
  const beside = (at: string, first: MovedFirst = 'yes'): ReadonlyMap<number, MovedFirst> =>
    new Map([[Date.parse(at), first]])
  const moved = (changes: Partial<MadeSession> = {}): MadeSession =>
    made(push, { startAt: pull.startAt, ...changes })
  const kept = [made(pull), made(nextPush, { visibility: 'private' }), made(nextPull)]
  const late = slots.slice(1)

  it('holds a day it stands on at the very start of the day’s own to every edited one', () => {
    const rows = [moved({ visibility: 'friends' }), ...kept]

    expect(levels(holdLateSlots(slots, rows, ZONE, baseTime, beside(TUESDAY)))).toEqual([
      'private',
      'private',
      'private',
      'public',
    ])
  })

  it('leaves no edited session its own day alone, though they fill every open one', () => {
    const rows = [moved({ title: 'Pull' }), ...kept]

    expect(levels(holdLateSlots(late, rows, ZONE, baseTime, beside(TUESDAY)))).toEqual([
      'private',
      'private',
      'public',
    ])
  })

  it('holds every edited day when the one beside it was edited too', () => {
    const rows = [made(pull, { visibility: 'friends' }), ...kept.slice(1)]

    expect(levels(holdLateSlots(late, rows, ZONE, baseTime, beside(TUESDAY)))).toEqual([
      'private',
      'private',
      'public',
    ])
  })

  it('counts one not among those made, and none that is off the start', () => {
    const standing = (at: string): string[] =>
      levels(holdLateSlots(late, kept, ZONE, baseTime, beside(at)))

    expect(standing(TUESDAY)).toEqual(['private', 'private', 'public'])
    expect(standing('2026-04-07T14:00:00.000Z')).toEqual(['public', 'private', 'public'])
  })

  it('leaves a day it may have reached later to its own, but for one stricter than the series', () => {
    const levelsWith = (changes: Partial<MadeSession>): string[] =>
      levels(
        holdLateSlots(
          late,
          [made(pull), made(nextPush, { visibility: 'busy', ...changes }), made(nextPull)],
          ZONE,
          baseTime,
          beside(TUESDAY, 'unsure'),
        ),
      )

    expect(levelsWith({})).toEqual(['public', 'busy', 'public'])
    expect(levelsWith({ stricter: true })).toEqual(['busy', 'busy', 'public'])
  })

  it('holds a day it may have reached later to the edited ones on that day', () => {
    const rows = [moved({ visibility: 'friends' }), ...kept]

    expect(levels(holdLateSlots(slots, rows, ZONE, baseTime, beside(TUESDAY, 'unsure')))).toEqual([
      'private',
      'friends',
      'private',
      'public',
    ])
  })
})

describe('holdLateSlots on a day with two times', () => {
  const EVENING = '2026-04-06T22:00:00.000Z'
  const evening = slot('Push', EVENING)
  const byTitleTime = (each: LateSlot): number =>
    each.startAt.getTime() === evening.startAt.getTime() ? 1 : 0
  const atEvening = (changes?: Partial<MadeSession>): MadeSession => ({
    ...made(evening, changes),
    seriesSlot: 1,
  })
  const held = (rows: readonly MadeSession[]): object =>
    Object.fromEntries(
      holdLateSlots([push, evening], rows, ZONE, byTitleTime, NONE_MOVED).map((row) => [
        row.slot.startAt.toISOString(),
        [row.held, row.slot.visibility],
      ]),
    )

  it('holds the time whose session was edited, and not the other', () => {
    expect(held([made(push, { visibility: 'private' }), atEvening()])).toEqual({
      [MONDAY]: [true, 'private'],
      [EVENING]: [false, 'public'],
    })
    expect(held([made(push), atEvening({ visibility: 'busy' })])).toEqual({
      [MONDAY]: [false, 'public'],
      [EVENING]: [true, 'busy'],
    })
  })

  it('holds each time to its own session when both were edited', () => {
    const rows = [made(push, { visibility: 'private' }), atEvening({ visibility: 'friends' })]

    expect(held(rows)).toEqual({ [MONDAY]: [true, 'private'], [EVENING]: [true, 'friends'] })
  })

  it('holds the time whose session moved to another day, or onto the other time', () => {
    for (const startAt of [new Date(TUESDAY), push.startAt]) {
      expect(held([made(push), atEvening({ visibility: 'private', startAt })])).toEqual({
        [MONDAY]: [false, 'public'],
        [EVENING]: [true, 'private'],
      })
    }
  })
})

describe('startsBesideMoved', () => {
  const at = (startAt: string | null, changes: Partial<StandingSession> = {}): StandingSession => ({
    startAt: startAt === null ? null : new Date(startAt),
    movedFromAt: null,
    createdAt: new Date('2026-04-01T09:00:00.000Z'),
    updatedAt: new Date('2026-04-01T09:00:00.000Z'),
    onlyMoved: true,
    ...changes,
  })
  const from = (start: string): Partial<StandingSession> => ({ movedFromAt: new Date(start) })

  it('tells the starts a moved session has with one of the day’s own, and no other', () => {
    expect([
      ...startsBesideMoved([
        at(MONDAY),
        at(MONDAY),
        at(TUESDAY, from(MONDAY)),
        at(NEXT_MONDAY, from(MONDAY)),
        at(NEXT_MONDAY),
        at(NEXT_TUESDAY, from(MONDAY)),
        at(NEXT_TUESDAY, from(TUESDAY)),
        at(null, from(MONDAY)),
        at(null),
      ]).keys(),
    ]).toEqual([Date.parse(NEXT_MONDAY)])
  })

  it('counts one moved back to where it began as the day’s own', () => {
    const rows = [at(MONDAY, from(MONDAY)), at(MONDAY, from(TUESDAY))]

    expect([...startsBesideMoved(rows).keys()]).toEqual([Date.parse(MONDAY)])
  })

  const EARLIER = new Date('2026-03-31T09:00:00.000Z')
  const LATER = new Date('2026-04-02T09:00:00.000Z')

  it.each<readonly [string, Partial<StandingSession>, MovedFirst]>([
    ['last changed before the other was made', { updatedAt: EARLIER }, 'yes'],
    ['last changed as the other was made', {}, 'yes'],
    ['changed since', { updatedAt: LATER }, 'unsure'],
    ['changed since by more', { updatedAt: LATER, onlyMoved: false }, 'yes'],
  ])('tells whether the moved one came first: %s', (_name, changes, first) => {
    const moved = at(MONDAY, { ...from(TUESDAY), ...changes })

    expect(startsBesideMoved([at(MONDAY), moved])).toEqual(new Map([[Date.parse(MONDAY), first]]))
  })

  it('says a moved one came first when it did for any of the others there', () => {
    const moved = at(MONDAY, { ...from(TUESDAY), updatedAt: LATER })
    const later = at(MONDAY, { createdAt: new Date('2026-04-03T09:00:00.000Z') })

    for (const rows of [
      [moved, later, at(MONDAY)],
      [moved, at(MONDAY), later],
    ]) {
      expect([...startsBesideMoved(rows).values()]).toEqual(['yes'])
    }
  })

  it('names the moved sessions one was made beside', () => {
    const own = at(MONDAY)
    const first = at(MONDAY, from(TUESDAY))
    const rows = [
      own,
      first,
      at(MONDAY, { ...from(TUESDAY), updatedAt: LATER }),
      at(MONDAY, from(MONDAY)),
      at(TUESDAY, from(MONDAY)),
    ]

    expect(movedBefore(rows, own)).toEqual([first])
  })
})

describe('withOnlyMoved', () => {
  const row = (changes: Partial<ShapedSession> = {}): ShapedSession => ({
    ...made(push),
    endAt: new Date(push.startAt.getTime() + 3_600_000),
    location: 'North hall',
    status: 'pending',
    checkedIn: false,
    fixed: false,
    ...changes,
  })
  const next = {
    startAt: nextPush.startAt,
    endAt: new Date(nextPush.startAt.getTime() + 3_600_000),
  }
  const marks = (...rows: ShapedSession[]): boolean[] =>
    withOnlyMoved(rows).map((each) => each.onlyMoved)

  it('says one is as an unedited one of its time but for where it stands', () => {
    expect(marks(row(), row({ ...next, edited: true }))).toEqual([true, true])
  })

  it.each([
    ['done', { status: 'completed' }],
    ['checked in', { checkedIn: true }],
    ['Fixed', { fixed: true }],
    ['renamed', { title: 'Legs' }],
    ['described anew', { description: 'Slow' }],
    ['elsewhere', { location: 'South hall' }],
    ['longer', { endAt: new Date(next.endAt.getTime() + 60_000) }],
    ['shared less', { visibility: 'busy' }],
    ['without its place shown', { locationVisible: false }],
    ['without its description shown', { descriptionVisible: false }],
    ['with a block of its own', { details: [note('a', true)] }],
    ['for another time of the day', { seriesSlot: 1 }],
  ] as const)('says one %s is not', (_name, changes) => {
    expect(marks(row(), row({ ...next, edited: true, ...changes }))).toEqual([true, false])
  })

  it('says none is once every one was edited', () => {
    expect(marks(row({ edited: true }))).toEqual([false])
  })
})

describe('markEdited', () => {
  const merged: MergedSharing = {
    timeZone: ZONE,
    visibility: 'friends',
    locationVisible: true,
    descriptionVisible: true,
    details: [note('a', true)],
    dayVariants: [{ weekday: 1, details: [note('a', false), note('b', true)] }, { weekday: 3 }],
  }
  const same = { visibility: 'friends', details: [note('a', true)] } as const
  const tuesday = made(slot('Pull', TUESDAY, same))
  const monday = made(
    slot('Push', MONDAY, { ...same, details: [note('a', false), note('b', true)] }),
  )
  const wednesday = made(slot('Legs', '2026-04-08T13:00:00.000Z', same))

  it('leaves a session sharing what the merged series does on its weekday, or more', () => {
    const rows = [tuesday, monday, wednesday, { ...tuesday, visibility: 'public' as const }]

    expect(markEdited(rows, merged).map((row) => row.edited)).toEqual([false, false, false, false])
  })

  it.each([
    ['level', { ...tuesday, visibility: 'busy' }],
    ['place', { ...tuesday, locationVisible: false }],
    ['description', { ...tuesday, descriptionVisible: false }],
    ['block', { ...tuesday, details: [note('a', false)] }],
    ['block of a weekday’s own', { ...monday, details: [note('a', false), note('b', false)] }],
    ['block on a weekday without its own', { ...wednesday, details: [note('a', false)] }],
  ] as const)('counts one with a stricter %s as edited', (_name, row) => {
    const marked = { ...row, edited: true, stricter: true }

    expect(markEdited([row], merged)[0]).toEqual(marked)
    expect(markEdited([{ ...row, edited: true }], merged)[0]).toEqual(marked)
  })

  it('reads the blocks of the session’s own time of the weekday', () => {
    const closed = { ...tuesday, startAt: new Date(MONDAY), details: [note('a', false)] }
    const twice = { ...merged, dayVariants: [{ weekday: 1, slot: 1, details: [note('a', false)] }] }

    const rows = [closed, { ...closed, seriesSlot: 1 }]
    expect(markEdited(rows, twice).map((row) => row.edited)).toEqual([true, false])
  })

  it('reads the weekday in UTC for a series without a zone', () => {
    const late = { ...monday, startAt: new Date('2026-04-07T03:30:00.000Z') } // Monday in New York

    expect(markEdited([late], merged)[0]!.edited).toBe(false)
    expect(markEdited([late], { ...merged, timeZone: null })[0]!.edited).toBe(true)
  })

  it('keeps one already edited, or not edited and without a time, as it is', () => {
    const edited = made(push, {})
    const untimed = { ...tuesday, startAt: null, visibility: 'private' as const }

    expect(markEdited([edited, untimed], merged)).toEqual([edited, untimed])
  })

  it.each([
    ['as much as', 'busy', false],
    ['less than', 'private', true],
  ] as const)(
    'reads one sharing %s the moved one it was made beside',
    (_name, visibility, edited) => {
      const beside = { ...tuesday, visibility: 'busy', details: [note('a', false)] } as const
      const row = { ...beside, visibility, madeBeside: [beside] }

      expect(markEdited([row], merged)).toEqual([{ ...row, edited, stricter: edited }])
    },
  )

  it('compares one changed since with the merged series alone', () => {
    const row = { ...tuesday, visibility: 'busy', edited: true } as const

    expect(markEdited([{ ...row, madeBeside: [row] }], merged)[0]!.stricter).toBe(true)
  })

  it('takes an edited one without a time for a stricter one', () => {
    const untimed = made(push, { startAt: null })

    expect(markEdited([untimed], merged)).toEqual([{ ...untimed, stricter: true }])
  })
})
