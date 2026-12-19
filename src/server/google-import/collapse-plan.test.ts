import { describe, expect, it } from 'vitest'
import { planCollapse, type CollapseLink } from '@/server/google-import/collapse-plan'

// #377 PR 2b: the pure planner behind the collapse of duplicate imports that
// are already stored. A group is one person's links in different calendars
// with the same uid key; the keeper holds the user's data, else it is the
// first imported; a loser with data is only ever detached, never retired.

const CAL_A = 'calendar-a'
const CAL_B = 'calendar-b'
const CAL_C = 'calendar-c'
const UID = 'meeting-1@google.com'
const OTHER_UID = 'meeting-2@google.com'
const T1 = new Date('2027-01-01T09:00:00Z')
const T2 = new Date('2027-01-02T09:00:00Z')
const T3 = new Date('2027-01-03T09:00:00Z')
const SLOT_1 = new Date('2027-01-12T15:00:00Z')
const SLOT_2 = new Date('2027-01-19T15:00:00Z')

function link(id: string, overrides: Partial<CollapseLink> = {}): CollapseLink {
  return {
    id,
    calendarId: CAL_A,
    kind: 'event',
    state: 'active',
    eventId: `event-${id}`,
    seriesId: null,
    icalUid: UID,
    recurringEventId: null,
    originalStartAt: null,
    releasedAt: null,
    createdAt: T1,
    checkIns: 0,
    edited: false,
    fixed: false,
    ...overrides,
  }
}

function instance(id: string, calendarId: string, slot: Date, createdAt = T1): CollapseLink {
  return link(id, {
    calendarId,
    kind: 'instance',
    recurringEventId: `master-${calendarId}`,
    originalStartAt: slot,
    createdAt,
  })
}

const ids = (links: readonly CollapseLink[]): string[] => links.map((l) => l.id)
const losers = (plan: ReturnType<typeof planCollapse>, group = 0) =>
  plan.groups[group]!.losers.map(({ link: l, action }) => [l.id, action])

describe('planCollapse: groups', () => {
  it('groups one meeting imported in two calendars, keeping the first imported', () => {
    const plan = planCollapse([
      link('b', { calendarId: CAL_B, createdAt: T2 }),
      link('a', { calendarId: CAL_A, createdAt: T1 }),
    ])
    expect(plan.groups).toHaveLength(1)
    expect(ids(plan.groups[0]!.keep)).toEqual(['a'])
    expect(losers(plan)).toEqual([['b', 'retire']])
    expect(plan.held).toBe(0)
    expect(plan.truncated).toBe(false)
  })

  it('finds no group in a meeting held by one link, or by two links of one calendar', () => {
    expect(planCollapse([link('a')]).groups).toEqual([])
    expect(planCollapse([link('a'), link('b', { createdAt: T2 })]).groups).toEqual([])
  })

  it('keeps different meetings apart', () => {
    const plan = planCollapse([
      link('a', { calendarId: CAL_A }),
      link('b', { calendarId: CAL_B, icalUid: OTHER_UID }),
    ])
    expect(plan.groups).toEqual([])
  })

  it('groups a meeting held in three calendars once', () => {
    const plan = planCollapse([
      link('c', { calendarId: CAL_C, createdAt: T3 }),
      link('a', { calendarId: CAL_A, createdAt: T1 }),
      link('b', { calendarId: CAL_B, createdAt: T2 }),
    ])
    expect(plan.groups).toHaveLength(1)
    expect(ids(plan.groups[0]!.keep)).toEqual(['a'])
    expect(losers(plan)).toEqual([
      ['b', 'retire'],
      ['c', 'retire'],
    ])
  })

  it('plans each of several meetings as its own group', () => {
    const plan = planCollapse([
      link('a1', { calendarId: CAL_A }),
      link('b1', { calendarId: CAL_B, createdAt: T2 }),
      link('a2', { calendarId: CAL_A, icalUid: OTHER_UID, createdAt: T2 }),
      link('b2', { calendarId: CAL_B, icalUid: OTHER_UID, createdAt: T1 }),
    ])
    expect(plan.groups.map((g) => ids(g.keep))).toEqual([['a1'], ['b2']])
    expect(plan.groups.map((g) => g.losers.map((l) => l.link.id))).toEqual([['b1'], ['a2']])
  })

  it('breaks a tie on the import time by the link id', () => {
    const plan = planCollapse([link('y', { calendarId: CAL_B }), link('x', { calendarId: CAL_A })])
    expect(ids(plan.groups[0]!.keep)).toEqual(['x'])
  })
})

describe('planCollapse: instances are keyed by their original start', () => {
  it('never groups two instances of one meeting with different original starts', () => {
    const plan = planCollapse([instance('a', CAL_A, SLOT_1), instance('b', CAL_B, SLOT_2)])
    expect(plan.groups).toEqual([])
  })

  it('groups the same instance across calendars', () => {
    const plan = planCollapse([
      instance('a', CAL_A, SLOT_1),
      instance('b', CAL_B, SLOT_1, T2),
      instance('c', CAL_B, SLOT_2),
    ])
    expect(plan.groups).toHaveLength(1)
    expect(ids(plan.groups[0]!.keep)).toEqual(['a'])
    expect(losers(plan)).toEqual([['b', 'retire']])
  })

  it('never groups an instance with its master', () => {
    const plan = planCollapse([
      link('master', { calendarId: CAL_A, kind: 'series', eventId: null, seriesId: 's' }),
      instance('b', CAL_B, SLOT_1),
    ])
    expect(plan.groups).toEqual([])
  })

  it('leaves out an instance with no original start, which must never stand for its master', () => {
    const plan = planCollapse([
      link('master', { calendarId: CAL_A }),
      link('b', { calendarId: CAL_B, kind: 'instance', recurringEventId: 'm' }),
    ])
    expect(plan.groups).toEqual([])
  })
})

describe('planCollapse: which links take part', () => {
  it('leaves out a released link', () => {
    expect(
      planCollapse([link('a'), link('b', { calendarId: CAL_B, releasedAt: T2 })]).groups,
    ).toEqual([])
    const plan = planCollapse([
      link('r', { calendarId: CAL_C, releasedAt: T2 }),
      link('a', { calendarId: CAL_A, createdAt: T2 }),
      link('b', { calendarId: CAL_B, createdAt: T3 }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['a'])
    expect(losers(plan)).toEqual([['b', 'retire']])
  })

  it('leaves out a suppressed link: it holds no row', () => {
    const plan = planCollapse([
      link('a'),
      link('b', { calendarId: CAL_B, state: 'suppressed', eventId: null }),
    ])
    expect(plan.groups).toEqual([])
  })

  it('takes part with a detached link: it still holds its row', () => {
    const plan = planCollapse([
      link('a', { state: 'detached', edited: true }),
      link('b', { calendarId: CAL_B, createdAt: T2 }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['b'])
    expect(losers(plan)).toEqual([['a', 'already-detached']])
  })

  it('leaves out a cancelled slot: it has no row and goes with its master', () => {
    const cancelled = (id: string, calendarId: string): CollapseLink =>
      link(id, {
        calendarId,
        kind: 'cancelled',
        eventId: null,
        seriesId: 's',
        recurringEventId: 'm',
        originalStartAt: SLOT_1,
      })
    expect(planCollapse([cancelled('a', CAL_A), cancelled('b', CAL_B)]).groups).toEqual([])
  })

  it('leaves out a link with no iCalUID yet', () => {
    expect(
      planCollapse([link('a', { icalUid: null }), link('b', { calendarId: CAL_B, icalUid: null })])
        .groups,
    ).toEqual([])
  })

  it('groups masters by their iCalUID: a series and a fallback master', () => {
    const plan = planCollapse([
      link('a', { kind: 'series', eventId: null, seriesId: 's-a' }),
      link('b', { calendarId: CAL_B, kind: 'fallback', eventId: null, createdAt: T2 }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['a'])
    expect(losers(plan)).toEqual([['b', 'retire']])
  })
})

describe('planCollapse: the keeper holds the data, and data is never dropped', () => {
  it('keeps the edited link over an earlier one with no data', () => {
    const plan = planCollapse([
      link('a', { createdAt: T1 }),
      link('b', { calendarId: CAL_B, createdAt: T2, edited: true }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['b'])
    expect(losers(plan)).toEqual([['a', 'retire']])
  })

  it('keeps the link with check-ins over an earlier edited one, which is detached', () => {
    const plan = planCollapse([
      link('a', { createdAt: T1, edited: true }),
      link('b', { calendarId: CAL_B, createdAt: T2, checkIns: 1 }),
      link('c', { calendarId: CAL_C, createdAt: T3 }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['b'])
    expect(losers(plan)).toEqual([
      ['a', 'detach'],
      ['c', 'retire'],
    ])
  })

  it('keeps the first imported of two edited links and detaches the other', () => {
    const plan = planCollapse([
      link('b', { calendarId: CAL_B, createdAt: T2, edited: true }),
      link('a', { calendarId: CAL_A, createdAt: T1, edited: true }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['a'])
    expect(losers(plan)).toEqual([['b', 'detach']])
  })

  it('keeps every link of a group where two have check-ins, and merges nothing', () => {
    const plan = planCollapse([
      link('a', { createdAt: T1, checkIns: 1 }),
      link('b', { calendarId: CAL_B, createdAt: T2, checkIns: 2 }),
      link('c', { calendarId: CAL_C, createdAt: T3 }),
    ])
    expect(plan.groups).toHaveLength(1)
    expect(ids(plan.groups[0]!.keep)).toEqual(['a', 'b', 'c'])
    expect(plan.groups[0]!.losers).toEqual([])
    expect(plan.held).toBe(1)
  })

  it('never plans a fixed link to be retired: it is kept or detached', () => {
    const kept = planCollapse([
      link('a', { createdAt: T1 }),
      link('b', { calendarId: CAL_B, createdAt: T2, fixed: true }),
    ])
    expect(ids(kept.groups[0]!.keep)).toEqual(['b'])
    expect(losers(kept)).toEqual([['a', 'retire']])

    const both = planCollapse([
      link('a', { createdAt: T1, fixed: true }),
      link('b', { calendarId: CAL_B, createdAt: T2, fixed: true }),
    ])
    expect(losers(both)).toEqual([['b', 'detach']])

    const behindCheckIns = planCollapse([
      link('a', { createdAt: T1, fixed: true }),
      link('b', { calendarId: CAL_B, createdAt: T2, checkIns: 1 }),
    ])
    expect(losers(behindCheckIns)).toEqual([['a', 'detach']])
  })
})

describe('planCollapse: a bounded read', () => {
  it('drops the meeting the limit cut, so a group is planned only whole', () => {
    const rows = [
      link('a1', { calendarId: CAL_A }),
      link('b1', { calendarId: CAL_B, createdAt: T2 }),
      link('a2', { calendarId: CAL_A, icalUid: OTHER_UID }),
      link('b2', { calendarId: CAL_B, icalUid: OTHER_UID, createdAt: T2 }),
      link('c2', { calendarId: CAL_C, icalUid: OTHER_UID, createdAt: T3 }),
    ]
    const plan = planCollapse(rows, 4)
    expect(plan.truncated).toBe(true)
    expect(plan.groups.map((g) => ids(g.keep))).toEqual([['a1']])
  })

  // A child with no original start has no uid key, yet sorts among its
  // iCalUID's masters (`original_start_at nulls first`): the cut is the raw
  // sort key, so the meeting it splits is still dropped whole (review 3, CUT).
  it('drops the meeting the limit cut at a child with no original start', () => {
    const rows = [
      link('a1', { calendarId: CAL_A }),
      link('b1', { calendarId: CAL_B, createdAt: T2 }),
      link('a2', { calendarId: CAL_A, icalUid: OTHER_UID, kind: 'series', seriesId: 's-a2' }),
      link('b2', { calendarId: CAL_B, icalUid: OTHER_UID, kind: 'series', seriesId: 's-b2' }),
      link('c2', {
        calendarId: CAL_C,
        icalUid: OTHER_UID,
        kind: 'instance',
        recurringEventId: 'master-c',
      }),
    ]
    const plan = planCollapse(rows, 4)
    expect(plan.truncated).toBe(true)
    expect(plan.groups.map((g) => ids(g.keep))).toEqual([['a1']])
  })

  it('keeps a whole meeting before a cut at another original start of its iCalUID', () => {
    const rows = [
      link('a', { calendarId: CAL_A, kind: 'series', eventId: null, seriesId: 's-a' }),
      link('b', { calendarId: CAL_B, kind: 'series', eventId: null, seriesId: 's-b' }),
      instance('ia', CAL_A, SLOT_1),
      instance('ib', CAL_B, SLOT_1, T2),
    ]
    const plan = planCollapse(rows, 3)
    expect(plan.truncated).toBe(true)
    expect(plan.groups.map((g) => ids(g.keep))).toEqual([['a']])
  })

  it('plans every row when the read came back within the limit', () => {
    const plan = planCollapse([link('a'), link('b', { calendarId: CAL_B, createdAt: T2 })], 2)
    expect(plan.truncated).toBe(false)
    expect(plan.groups).toHaveLength(1)
  })
})

describe('planCollapse: review fixes (#377 PR 2b)', () => {
  it('never keeps a link whose row is gone over a live copy (PROBE1)', () => {
    const plan = planCollapse([
      link('a', { createdAt: T1, eventId: null }),
      link('b', { calendarId: CAL_B, createdAt: T2 }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['b'])
    expect(losers(plan)).toEqual([['a', 'retire']])
  })

  it('never keeps a fallback master over a series (PROBE3)', () => {
    const plan = planCollapse([
      link('a', { kind: 'fallback', eventId: null, createdAt: T1 }),
      link('b', { calendarId: CAL_B, kind: 'series', eventId: null, seriesId: 's', createdAt: T2 }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['b'])
    expect(losers(plan)).toEqual([['a', 'retire']])
  })

  it('plans nothing for a group where no link holds a row', () => {
    const plan = planCollapse([
      link('a', { kind: 'fallback', eventId: null }),
      link('b', { calendarId: CAL_B, eventId: null, createdAt: T2 }),
    ])
    expect(plan.groups).toEqual([])
  })

  it('keeps an active link with a row over an earlier detached one with no data (PROBE2)', () => {
    const plan = planCollapse([
      link('a', { state: 'detached', createdAt: T1 }),
      link('b', { calendarId: CAL_B, createdAt: T2 }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['b'])
    expect(losers(plan)).toEqual([['a', 'already-detached']])
  })

  it('keeps the first imported when every copy is detached with no data', () => {
    const plan = planCollapse([
      link('b', { calendarId: CAL_B, state: 'detached', createdAt: T2 }),
      link('a', { state: 'detached', createdAt: T1 }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['a'])
    expect(losers(plan)).toEqual([['b', 'already-detached']])
  })

  it('keeps the first imported with data when every copy is detached', () => {
    const plan = planCollapse([
      link('a', { state: 'detached', createdAt: T1 }),
      link('b', { calendarId: CAL_B, state: 'detached', createdAt: T2, edited: true }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['b'])
    expect(losers(plan)).toEqual([['a', 'already-detached']])
  })

  it('plans an already detached loser with data as a no-op, not a detach', () => {
    const plan = planCollapse([
      link('a', { createdAt: T1, checkIns: 1 }),
      link('b', { calendarId: CAL_B, createdAt: T2, state: 'detached', fixed: true }),
    ])
    expect(losers(plan)).toEqual([['b', 'already-detached']])
  })

  describe('children follow their master', () => {
    const master = (id: string, calendarId: string, extra: Partial<CollapseLink> = {}) =>
      link(id, { calendarId, kind: 'series', eventId: null, seriesId: `s-${id}`, ...extra })

    it("keeps the child copy in the master keeper's calendar", () => {
      const plan = planCollapse([
        master('ma', CAL_A, { createdAt: T1 }),
        master('mb', CAL_B, { createdAt: T2, checkIns: 1 }),
        instance('ca', CAL_A, SLOT_1, T1),
        instance('cb', CAL_B, SLOT_1, T2),
      ])
      const child = plan.groups.find((g) => g.keep[0]!.kind === 'instance')!
      expect(ids(child.keep)).toEqual(['cb'])
      expect(child.losers.map((l) => [l.link.id, l.action])).toEqual([['ca', 'retire']])
    })

    it('detaches, never retires, a child with its own data in the other calendar', () => {
      const plan = planCollapse([
        master('ma', CAL_A, { createdAt: T1 }),
        master('mb', CAL_B, { createdAt: T2, edited: true }),
        { ...instance('ca', CAL_A, SLOT_1, T1), edited: true },
        instance('cb', CAL_B, SLOT_1, T2),
      ])
      const child = plan.groups.find((g) => g.keep[0]!.kind === 'instance')!
      expect(ids(child.keep)).toEqual(['cb'])
      expect(child.losers.map((l) => [l.link.id, l.action])).toEqual([['ca', 'detach']])
    })

    it('falls back to the plain rule when the master calendar holds no row for the child', () => {
      const plan = planCollapse([
        master('ma', CAL_A, { createdAt: T1 }),
        master('mb', CAL_B, { createdAt: T2, edited: true }),
        instance('ca', CAL_A, SLOT_1, T1),
        { ...instance('cb', CAL_B, SLOT_1, T2), eventId: null },
        instance('cc', CAL_C, SLOT_1, T3),
      ])
      const child = plan.groups.find((g) => g.keep[0]!.kind === 'instance')!
      expect(ids(child.keep)).toEqual(['ca'])
    })

    it('keeps the copy in the master calendar over an active check-ins copy elsewhere (Q2)', () => {
      const plan = planCollapse([
        master('ma', CAL_A, { createdAt: T1 }),
        master('mb', CAL_B, { createdAt: T2 }),
        instance('ca', CAL_A, SLOT_1, T2),
        { ...instance('cb', CAL_B, SLOT_1, T1), checkIns: 1 },
      ])
      const child = plan.groups.find((g) => g.keep[0]!.kind === 'instance')!
      expect(ids(child.keep)).toEqual(['ca'])
      expect(child.losers.map((l) => [l.link.id, l.action])).toEqual([['cb', 'detach']])
      expect(plan.held).toBe(0)
    })

    it('still keeps an active check-ins copy over a detached master-calendar copy (Q1)', () => {
      const plan = planCollapse([
        master('ma', CAL_A, { createdAt: T1 }),
        master('mb', CAL_B, { createdAt: T2 }),
        { ...instance('ca', CAL_A, SLOT_1, T1), state: 'detached' },
        { ...instance('cb', CAL_B, SLOT_1, T2), checkIns: 1 },
      ])
      const child = plan.groups.find((g) => g.keep[0]!.kind === 'instance')!
      expect(ids(child.keep)).toEqual(['cb'])
      expect(child.losers.map((l) => [l.link.id, l.action])).toEqual([['ca', 'already-detached']])
    })

    it('lets a check-ins copy win when every master copy is detached (Q2: active master only)', () => {
      const plan = planCollapse([
        master('ma', CAL_A, { createdAt: T1, state: 'detached' }),
        master('mb', CAL_B, { createdAt: T2, state: 'detached' }),
        instance('ca', CAL_A, SLOT_1, T1),
        { ...instance('cb', CAL_B, SLOT_1, T2), checkIns: 1 },
      ])
      const child = plan.groups.find((g) => g.keep[0]!.kind === 'instance')!
      expect(ids(child.keep)).toEqual(['cb'])
      expect(child.losers.map((l) => [l.link.id, l.action])).toEqual([['ca', 'retire']])
    })

    it('still holds a child group whole when two copies have check-ins, one in the master calendar', () => {
      const plan = planCollapse([
        master('ma', CAL_A, { createdAt: T1 }),
        master('mb', CAL_B, { createdAt: T2 }),
        { ...instance('ca', CAL_A, SLOT_1, T1), checkIns: 1 },
        { ...instance('cb', CAL_B, SLOT_1, T2), checkIns: 1 },
      ])
      const child = plan.groups.find((g) => g.keep[0]!.kind === 'instance')!
      expect(ids(child.keep)).toEqual(['ca', 'cb'])
      expect(child.losers).toEqual([])
      expect(plan.held).toBe(1)
    })
  })
})

describe('planCollapse: a fallback master is scored by its instance rows (#377 PR 2b review 2)', () => {
  const fallback = (id: string, extra: Partial<CollapseLink> = {}) =>
    link(id, { kind: 'fallback', eventId: null, createdAt: T1, ...extra })
  const series = (id: string, extra: Partial<CollapseLink> = {}) =>
    link(id, { calendarId: CAL_B, kind: 'series', eventId: null, seriesId: `s-${id}`, ...extra })

  it('holds a group where the fallback’s instance rows and the series both have check-ins', () => {
    const plan = planCollapse([fallback('a', { checkIns: 1 }), series('b', { checkIns: 2 })])
    expect(plan.held).toBe(1)
    expect(ids(plan.groups[0]!.keep)).toEqual(['a', 'b'])
    expect(plan.groups[0]!.losers).toEqual([])
  })

  it('keeps the series, never the fallback, when only the fallback’s instances have check-ins', () => {
    const plan = planCollapse([fallback('a', { checkIns: 1 }), series('b', { createdAt: T2 })])
    expect(plan.held).toBe(0)
    expect(ids(plan.groups[0]!.keep)).toEqual(['b'])
    expect(losers(plan)).toEqual([['a', 'detach']])
  })

  it('detaches, never retires, a fallback whose instance rows hold an edit', () => {
    const plan = planCollapse([fallback('a', { edited: true }), series('b', { createdAt: T2 })])
    expect(losers(plan)).toEqual([['a', 'detach']])
  })
})

// Director ruling, 16:23Z (Q1, Q2): a live active copy that holds a row always
// wins over a detached one; the detached copy is left as it is, its data with it.
describe('planCollapse: an active copy wins over a detached one (#377 ruling Q1, Q2)', () => {
  it.each([
    ['check-ins', { checkIns: 1 }],
    ['an edit', { edited: true }],
    ['a fixed flag', { fixed: true }],
  ] as const)('keeps the active copy over an earlier detached one with %s', (_name, data) => {
    const plan = planCollapse([
      link('a', { state: 'detached', createdAt: T1, ...data }),
      link('b', { calendarId: CAL_B, createdAt: T2 }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['b'])
    expect(losers(plan)).toEqual([['a', 'already-detached']])
    expect(plan.held).toBe(0)
  })

  it('still holds a group where a detached and an active copy both have check-ins', () => {
    const plan = planCollapse([
      link('a', { state: 'detached', createdAt: T1, checkIns: 1 }),
      link('b', { calendarId: CAL_B, createdAt: T2, checkIns: 1 }),
    ])
    expect(plan.held).toBe(1)
    expect(ids(plan.groups[0]!.keep)).toEqual(['a', 'b'])
  })

  it('orders the active copies by check-ins, then data, then first imported', () => {
    const plan = planCollapse([
      link('a', { state: 'detached', createdAt: T1, checkIns: 1 }),
      link('b', { calendarId: CAL_B, createdAt: T2 }),
      link('c', { calendarId: CAL_C, createdAt: T3, edited: true }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['c'])
    expect(losers(plan)).toEqual([
      ['a', 'already-detached'],
      ['b', 'retire'],
    ])
  })

  it('never keeps a detached copy over an active one whose row is gone: neither holds a row', () => {
    const plan = planCollapse([
      link('a', { state: 'detached', createdAt: T1, edited: true }),
      link('b', { calendarId: CAL_B, createdAt: T2, eventId: null }),
    ])
    expect(ids(plan.groups[0]!.keep)).toEqual(['a'])
    expect(losers(plan)).toEqual([['b', 'retire']])
  })

  // The reviewer's CHILD-RULE2: master B is detached with a past check-in,
  // master A is active with no data, and neither override holds data.
  it('keeps a live active child with its active master, never a detached one (CHILD-RULE2)', () => {
    const master = (id: string, calendarId: string, extra: Partial<CollapseLink>) =>
      link(id, { calendarId, kind: 'series', eventId: null, seriesId: `s-${id}`, ...extra })
    const override = (id: string, calendarId: string, extra: Partial<CollapseLink>) =>
      link(id, {
        calendarId,
        kind: 'override',
        recurringEventId: `master-${calendarId}`,
        originalStartAt: SLOT_1,
        ...extra,
      })
    const plan = planCollapse([
      master('ma', CAL_A, { createdAt: T1 }),
      master('mb', CAL_B, { createdAt: T2, state: 'detached', checkIns: 1 }),
      override('oa', CAL_A, { createdAt: T1 }),
      override('ob', CAL_B, { createdAt: T2, state: 'detached' }),
    ])
    const master_ = plan.groups.find((g) => g.keep[0]!.kind === 'series')!
    const child = plan.groups.find((g) => g.keep[0]!.kind === 'override')!
    expect(ids(master_.keep)).toEqual(['ma'])
    expect(master_.losers.map((l) => [l.link.id, l.action])).toEqual([['mb', 'already-detached']])
    expect(ids(child.keep)).toEqual(['oa'])
    expect(child.losers.map((l) => [l.link.id, l.action])).toEqual([['ob', 'already-detached']])
    expect(plan.held).toBe(0)
  })

  it('keeps an active child over a detached one in the calendar its master keeps', () => {
    const plan = planCollapse([
      link('ma', { calendarId: CAL_A, kind: 'series', eventId: null, seriesId: 's-a' }),
      link('mb', {
        calendarId: CAL_B,
        kind: 'series',
        eventId: null,
        seriesId: 's-b',
        createdAt: T2,
      }),
      { ...instance('ca', CAL_A, SLOT_1, T1), state: 'detached' },
      instance('cb', CAL_B, SLOT_1, T2),
    ])
    const child = plan.groups.find((g) => g.keep[0]!.kind === 'instance')!
    expect(ids(child.keep)).toEqual(['cb'])
    expect(child.losers.map((l) => [l.link.id, l.action])).toEqual([['ca', 'already-detached']])
  })
})
