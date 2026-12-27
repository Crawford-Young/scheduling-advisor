import { describe, expect, it } from 'vitest'
import {
  pairSessions,
  sessionAtStart,
  type PlannedTime,
  type SessionPairing,
  type StoredSession,
} from './series-match'

const MONDAY = '2027-3-1'
const WEDNESDAY = '2027-3-3'

function time(startAtMs: number, slot: number, more: Partial<PlannedTime> = {}): PlannedTime {
  return { startAtMs, slot, day: MONDAY, past: false, ...more }
}

function session(
  id: string,
  startAtMs: number,
  slot: number,
  more: Partial<StoredSession> = {},
): StoredSession {
  return {
    id,
    startAtMs,
    slot,
    day: MONDAY,
    deletable: true,
    holdsTime: true,
    fixed: false,
    ...more,
  }
}

const stays = { deletable: false }

/** The pairs as "start: id", in the order of the starts. */
function pairs({ byStart }: SessionPairing): string[] {
  return [...byStart].sort(([a], [b]) => a - b).map(([startAtMs, { id }]) => `${startAtMs}: ${id}`)
}

function left({ unpaired }: SessionPairing): string[] {
  return unpaired.map(({ id }) => id)
}

describe('sessionAtStart', () => {
  it('takes the one of the same slot, then one that stays, then any there', () => {
    const own = session('own', 9, 0)
    const other = session('other', 9, 1)
    const staying = session('staying', 9, 2, stays)
    expect(sessionAtStart([other, staying, own], time(9, 0))).toBe(own)
    expect(sessionAtStart([other, staying], time(9, 0))).toBe(staying)
    expect(sessionAtStart([other], time(9, 0))).toBe(other)
    expect(sessionAtStart([other], time(10, 0))).toBeUndefined()
  })
})

describe('pairSessions', () => {
  it('pairs by the start before the slot, so two times that swap keep their starts', () => {
    const result = pairSessions(
      [time(9, 1), time(18, 0)],
      [session('nine', 9, 0), session('six', 18, 1)],
      true,
    )
    expect(pairs(result)).toEqual(['9: nine', '18: six'])
    expect(result).toMatchObject({ unpaired: [], blocking: undefined })
  })

  it('pairs a moved time with the session of its slot, on its own day alone', () => {
    const result = pairSessions(
      [time(10, 0), time(110, 0, { day: WEDNESDAY })],
      [session('monday', 9, 0), session('evening', 18, 1)],
      true,
    )
    expect(pairs(result)).toEqual(['10: monday'])
    expect(left(result)).toEqual(['evening'])
  })

  it('leaves a session on a day with no time unpaired', () => {
    const away = session('away', 9, 0, { day: WEDNESDAY })
    expect(left(pairSessions([time(9, 0)], [away], true))).toEqual(['away'])
  })

  it('pairs a moved time with the deletable session of its slot before one that stays', () => {
    const result = pairSessions(
      [time(10, 0)],
      [session('fixed', 8, 0, stays), session('open', 9, 0)],
      true,
    )
    expect(pairs(result)).toEqual(['10: open'])
    expect(left(result)).toEqual(['fixed'])
  })

  it('lets a session that stays hold its moved time when every other has one', () => {
    const result = pairSessions(
      [time(10, 0), time(18, 1)],
      [session('fixed', 9, 0, stays), session('six', 18, 1)],
      true,
    )
    expect(pairs(result)).toEqual(['10: fixed', '18: six'])
  })

  it('gives that time to a deletable session that would go without one', () => {
    const result = pairSessions(
      [time(19, 0)],
      [session('begun', 9, 0, stays), session('six', 18, 1)],
      true,
    )
    expect(pairs(result)).toEqual(['19: six'])
    expect(left(result)).toEqual(['begun'])
    expect(result.blocking).toBeUndefined()
  })

  it('gives such a time to it without minding which of two that stay', () => {
    const result = pairSessions(
      [time(10, 0), time(19, 1)],
      [session('a', 9, 0, stays), session('b', 18, 1, stays), session('late', 21, 2)],
      true,
    )
    expect(pairs(result)).toEqual(['10: late', '19: b'])
    expect(result.blocking).toBeUndefined()
  })

  it('names the Fixed session in the way of a session that would go without a time', () => {
    const fixed = session('fixed', 9, 0, { ...stays, fixed: true })
    const result = pairSessions([time(10, 0)], [fixed, session('six', 18, 1)], true)
    expect(result.blocking).toBe(fixed)
  })

  it('leaves a Fixed session its time while one that is only begun can give its own up', () => {
    const result = pairSessions(
      [time(10, 0), time(19, 1)],
      [
        session('fixed', 9, 0, { ...stays, fixed: true }),
        session('begun', 18, 1, stays),
        session('late', 21, 2),
      ],
      true,
    )
    expect(pairs(result)).toEqual(['10: fixed', '19: late'])
    expect(result.blocking).toBeUndefined()
  })

  it('names the Fixed one when more sessions would go without than others can take', () => {
    const fixed = session('fixed', 9, 0, { ...stays, fixed: true })
    const result = pairSessions(
      [time(10, 0), time(19, 1)],
      [fixed, session('begun', 18, 1, stays), session('late', 21, 2), session('later', 22, 3)],
      true,
    )
    expect(result.blocking).toBe(fixed)
  })

  it('names the earliest of the Fixed sessions in the way, whichever day is planned first', () => {
    const nine = session('monday', 9, 0, { ...stays, fixed: true })
    const later = session('wednesday', 33, 0, { ...stays, fixed: true, day: WEDNESDAY })
    const result = pairSessions(
      [time(34, 0, { day: WEDNESDAY }), time(10, 0)],
      [later, nine, session('a', 18, 1), session('b', 42, 1, { day: WEDNESDAY })],
      true,
    )
    expect(result.blocking).toBe(nine)
  })

  it('lets several that stay give their times up, one to each that would go without', () => {
    const result = pairSessions(
      [time(20, 0), time(21, 1)],
      [
        session('eight', 8, 0, stays),
        session('nine', 9, 1, stays),
        session('six', 18, 2),
        session('seven', 19, 3),
      ],
      true,
    )
    expect(pairs(result)).toEqual(['20: six', '21: seven'])
    expect(left(result)).toEqual(['eight', 'nine'])
    expect(result.blocking).toBeUndefined()
  })

  it('names the earliest Fixed session of a day, whatever the order of its times', () => {
    const early = session('early', 7, 1, { ...stays, fixed: true })
    const late = session('late', 11, 0, { ...stays, fixed: true })
    const result = pairSessions(
      [time(10, 0), time(12, 1)],
      [late, early, session('six', 18, 2)],
      true,
    )
    expect(result.blocking).toBe(early)
  })

  it('pairs a time whose session another took with the one that other left', () => {
    const result = pairSessions(
      [time(18, 0), time(21, 1)],
      [session('fixed', 9, 0, stays), session('six', 18, 1)],
      true,
    )
    expect(pairs(result)).toEqual(['18: six', '21: fixed'])
    expect(result).toMatchObject({ unpaired: [], blocking: undefined })
  })

  it('follows that over several times, to a deletable session before one that stays', () => {
    const result = pairSessions(
      [time(12, 0), time(18, 1), time(21, 2)],
      [
        session('fixed', 7, 0, stays),
        session('nine', 9, 0),
        session('noon', 12, 1),
        session('six', 18, 2),
      ],
      true,
    )
    expect(pairs(result)).toEqual(['12: noon', '18: six', '21: nine'])
    expect(left(result)).toEqual(['fixed'])
  })

  it('leaves such a time without one when none is left, or it holds its start alone', () => {
    const six = session('six', 18, 1)
    const done = session('done', 9, 0, { deletable: false, holdsTime: false })
    const times = [time(18, 0), time(21, 1)]
    expect(pairs(pairSessions(times, [six], true))).toEqual(['18: six'])
    expect(pairs(pairSessions(times, [six, done], true))).toEqual(['18: six'])
  })

  it('leaves two times that took each other’s sessions, and one with none, as they are', () => {
    const result = pairSessions(
      [time(9, 1), time(18, 0), time(21, 2)],
      [session('nine', 9, 0), session('six', 18, 1)],
      true,
    )
    expect(pairs(result)).toEqual(['9: nine', '18: six'])
  })

  it('leaves a time already begun with the session that stays', () => {
    const result = pairSessions(
      [time(8, 0, { past: true })],
      [session('open', 18, 0), session('begun', 9, 0, stays)],
      true,
    )
    expect(pairs(result)).toEqual(['8: begun'])
    expect(left(result)).toEqual(['open'])
  })

  it('gives a time already begun the removable session of its slot when none stays', () => {
    const result = pairSessions([time(8, 0, { past: true })], [session('open', 9, 0)], true)
    expect(pairs(result)).toEqual(['8: open'])
    expect(left(result)).toEqual([])
  })

  it('gives no time to a session whose own was removed', () => {
    const result = pairSessions([time(9, 0)], [session('fixed', 18, 1, stays)], true)
    expect(pairs(result)).toEqual([])
    expect(left(result)).toEqual(['fixed'])
  })

  it('with one time a day, the session that stays holds it and gives it to none', () => {
    const result = pairSessions(
      [time(10, 0)],
      [session('open', 9, 0), session('fixed', 12, 0, stays)],
      false,
    )
    expect(pairs(result)).toEqual(['10: fixed'])
    expect(left(result)).toEqual(['open'])
  })

  it('with one time a day, the session that stays holds it before one at its start', () => {
    const nine = session('nine', 9, 0)
    const dragged = session('dragged', 22, 0, stays)
    const result = pairSessions([time(9, 0)], [nine, dragged], false)
    expect(pairs(result)).toEqual(['9: dragged'])
    expect(left(result)).toEqual(['nine'])
  })

  it('with one time a day and two sessions that stay, the one at its start holds it', () => {
    const dragged = session('dragged', 7, 0, stays)
    const nine = session('nine', 9, 0, stays)
    const result = pairSessions([time(9, 0)], [dragged, nine], false)
    expect(pairs(result)).toEqual(['9: nine'])
    expect(left(result)).toEqual(['dragged'])
  })

  it('a session that holds its start alone takes no moved time', () => {
    const checkedIn = session('checked in', 9, 0, { deletable: false, holdsTime: false })
    expect(pairs(pairSessions([time(9, 0)], [checkedIn], false))).toEqual(['9: checked in'])
    expect(pairs(pairSessions([time(10, 0)], [checkedIn], false))).toEqual([])
  })
})

describe('a session a person moved off its day', () => {
  const morning = time(8, 0)
  const evening = time(19, 1)
  const moved = session('moved', 18, 1, { ...stays, cameFrom: true })

  it('has the moved time of its number before one moved onto that day', () => {
    const visitor = session('visitor', 20, 1)
    const result = pairSessions([morning, evening], [visitor, session('own', 8, 0), moved], true)
    expect(pairs(result)).toEqual(['8: own', '19: moved'])
    expect(left(result)).toEqual(['visitor'])
  })

  it('has it before one that stands at that start', () => {
    const visitor = session('visitor', 19, 1)
    const result = pairSessions([evening], [visitor, moved], true)
    expect(pairs(result)).toEqual(['19: moved'])
    expect(left(result)).toEqual(['visitor'])
  })

  it('leaves the visitor no reason to refuse a save that a Fixed one is kept through', () => {
    const fixed = session('fixed', 9, 0, { ...stays, fixed: true })
    const visitor = session('visitor', 20, 1)
    const result = pairSessions([morning, evening], [fixed, visitor, moved], true)
    expect(result.blocking).toBeUndefined()
    expect(pairs(result)).toEqual(['8: fixed', '19: moved'])
  })

  it('takes any time left when the time of its number is gone', () => {
    const result = pairSessions([time(18, 2)], [moved], true)
    expect(pairs(result)).toEqual(['18: moved'])
  })
})
