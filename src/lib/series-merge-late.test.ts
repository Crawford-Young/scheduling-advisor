import { describe, expect, it } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { holdLateSlots, type LateSlot, type MadeSession } from '@/lib/series-merge-late'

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
  return { ...of, edited: changes !== undefined, ...changes }
}

const push = slot('Push', MONDAY)
const pull = slot('Pull', TUESDAY)
const nextPush = slot('Push', NEXT_MONDAY)
const nextPull = slot('Pull', NEXT_TUESDAY)
const slots = [push, pull, nextPush, nextPull]
const others = slots.slice(1).map((each) => made(each))

const levels = (rows: readonly LateSlot[]): string[] => rows.map((row) => row.visibility)

describe('holdLateSlots', () => {
  it('returns each slot itself when nothing was edited, whatever its session shares', () => {
    const rows = slots.map((each) => ({ ...made(each), visibility: 'private' as const }))

    holdLateSlots(slots, rows, ZONE).forEach((row, index) => expect(row).toBe(slots[index]))
  })

  it('returns the slot itself when its edited session shares as much or more', () => {
    const friends = slot('Push', MONDAY, { visibility: 'friends', locationVisible: false })
    const edited = made(friends, { visibility: 'public', locationVisible: true })

    expect(holdLateSlots([friends], [edited], ZONE)[0]).toBe(friends)
  })

  it.each([
    [{ visibility: 'friends' }],
    [{ visibility: 'private' }],
    [{ locationVisible: false }],
    [{ descriptionVisible: false }],
  ] as const)('takes %o from the slot’s own session, and only there', (cut) => {
    const [held, ...rest] = holdLateSlots(slots, [made(push, cut), ...others], ZONE)

    expect(held).toEqual({ ...push, ...cut })
    rest.forEach((row, index) => expect(row).toBe(slots[index + 1]))
  })

  it('takes a block’s Shared off by its id, the others and their content as the series has them', () => {
    const own = slot('Push', MONDAY, { details: [note('a', true), note('b', true)] })
    const edited = made(own, { details: [note('a', false), note('b', true)] })

    expect(holdLateSlots([own], [edited], ZONE)[0]!.details).toEqual([
      note('a', false),
      note('b', true),
    ])
  })

  it('takes the strictest of all edited sessions on the slot’s local day', () => {
    const late = new Date('2026-04-07T03:30:00.000Z') // still Monday in New York
    const rows = [
      made(push, { visibility: 'friends' }),
      made(nextPush, { startAt: late, visibility: 'busy', locationVisible: false }),
      made(pull),
      made(nextPush),
      made(nextPull),
    ]

    expect(holdLateSlots(slots, rows, ZONE)[0]).toMatchObject({
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: true,
    })
    // The same instant falls on Tuesday in UTC, the zone of a series without one.
    expect(levels(holdLateSlots(slots, rows, null))).toEqual([
      'friends',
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

    expect(levels(holdLateSlots(slots, [moved, ...others], ZONE))).toEqual([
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

    expect(levels(holdLateSlots([mine, pull, nextPull], rows, ZONE))).toEqual([
      'private',
      'private',
      'public',
    ])
  })

  it('leaves a day whose session was deleted while every edited one is at its place', () => {
    const rows = [made(push, { visibility: 'private' }), made(pull)]

    expect(levels(holdLateSlots(slots, rows, ZONE))).toEqual([
      'private',
      'public',
      'public',
      'public',
    ])
  })
})
