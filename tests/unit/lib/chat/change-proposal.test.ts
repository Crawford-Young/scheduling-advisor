import { describe, expect, it } from 'vitest'
import {
  MAX_PROPOSED_CHANGES,
  changeProposalForModel,
  changeProposalSummaries,
  confirmedSummaries,
  hasConfirmedChange,
  leftOutNote,
  movedTimes,
  proposedRefCount,
} from '@/lib/chat/change-proposal'

// cybond-specs#60: a change to many events is proposed in one compact call.
// A move names where each event starts, never a shift, so proposing it again
// after it was made finds it already done instead of moving it twice.
const ZONE = 'America/New_York'
// Tue 2 Mar 2027, 09:00–10:00 in New York (UTC-5).
const START = new Date('2027-03-02T14:00:00.000Z')
const END = new Date('2027-03-02T15:00:00.000Z')

describe('movedTimes', () => {
  it('a bare time keeps the event on its own day in the zone, and its length', () => {
    expect(movedTimes('07:30', START, END, ZONE)).toEqual({
      startAt: '2027-03-02T12:30:00.000Z',
      endAt: '2027-03-02T13:30:00.000Z',
    })
  })

  it('a day and time moves it to that day, keeping its length', () => {
    expect(movedTimes('2027-03-05 18:00', START, END, ZONE)).toEqual({
      startAt: '2027-03-05T23:00:00.000Z',
      endAt: '2027-03-06T00:00:00.000Z',
    })
  })

  it('reads the day in the zone, not in UTC', () => {
    // 2027-03-03 02:00Z is still Tue 2 Mar, 21:00, in New York.
    const late = new Date('2027-03-03T02:00:00.000Z')
    expect(movedTimes('20:00', late, null, ZONE)).toEqual({
      startAt: '2027-03-03T01:00:00.000Z',
    })
  })

  it('an event with no end moves only its start', () => {
    expect(movedTimes('08:00', START, null, ZONE)).toEqual({ startAt: '2027-03-02T13:00:00.000Z' })
  })

  it.each([
    '24:00',
    '07:60',
    '2027-02-30 07:00',
    '2027-13-01 07:00',
    '0999-03-02 07:00',
    '0000-01-01 07:00',
    '7:00',
    'soon',
  ])('is null for %s, which names no time', (to) => {
    expect(movedTimes(to, START, END, ZONE)).toBeNull()
  })
})

describe('proposedRefCount', () => {
  it('counts every ref the call names, deletes and moves together', () => {
    expect(proposedRefCount({})).toBe(0)
    expect(
      proposedRefCount({
        delete: [
          { ref: 'e1', title: 'Kite repair' },
          { ref: 'e2', title: 'Seed swap' },
        ],
        move: [
          { to: '07:00', refs: [{ ref: 'e3', title: 'Choir warmup' }] },
          {
            to: '08:00',
            refs: [
              { ref: 'e4', title: 'Tide pool count' },
              { ref: 'e5', title: 'Harbour fair' },
            ],
          },
        ],
      }),
    ).toBe(5)
  })

  it('caps one call well above a week of events', () => {
    expect(MAX_PROPOSED_CHANGES).toBeGreaterThanOrEqual(80)
  })
})

describe('leftOutNote', () => {
  it('says how many changes were left out and why, in words the card shows', () => {
    expect(leftOutNote('done', 1)).toBe('1 change already made, left out.')
    expect(leftOutNote('done', 3)).toBe('3 changes already made, left out.')
    expect(leftOutNote('unknown', 1)).toBe('1 event not found, left out.')
    expect(leftOutNote('unknown', 2)).toBe('2 events not found, left out.')
    expect(leftOutNote('invalid', 1)).toBe('1 change that cannot be made, left out.')
    expect(leftOutNote('mismatch', 1)).toBe('1 event not matching its title, left out.')
    expect(leftOutNote('mismatch', 2)).toBe('2 events not matching their titles, left out.')
    expect(leftOutNote('conflict', 1)).toBe('1 conflicting change, left out.')
    expect(leftOutNote('conflict', 4)).toBe('4 conflicting changes, left out.')
  })
})

// Review of #1097: "continue" must never move an event twice, whatever time
// the model sends, so the route hands the tool what this chat's cards confirmed.
describe('confirmedSummaries', () => {
  it("is every summary the user rows' [CONFIRMED] lines name, a Confirm all line's each", () => {
    expect(
      confirmedSummaries([
        'Push my swims back',
        '[CONFIRMED] Move Lantern walk · 2027-03-02 · 07:00–08:00',
        '[CONFIRMED] Delete Kiln check · 2027-03-03 · 10:00–11:00\n[CONFIRMED] Move Loom · 2027-03-04 · 08:00–09:00',
      ]),
    ).toEqual([
      'Move Lantern walk · 2027-03-02 · 07:00–08:00',
      'Delete Kiln check · 2027-03-03 · 10:00–11:00',
      'Move Loom · 2027-03-04 · 08:00–09:00',
    ])
  })

  it('skips every other line: typed words, a [CONFIRM] line, a denial and a bare prefix', () => {
    expect(
      confirmedSummaries([
        'continue',
        '[CONFIRM] Move Loom · 2027-03-04 · 08:00–09:00',
        '[DENY] Move Loom · 2027-03-04 · 08:00–09:00',
        '[CONFIRMED] ',
        'I said [CONFIRMED] Move Loom',
      ]),
    ).toEqual([])
  })

  // Review of #1097 round 2: a typed message is never a card's record, even
  // when one of its lines reads like one.
  it('reads only rows that open as a card record, never a [CONFIRMED] line inside typed words', () => {
    expect(
      confirmedSummaries([
        'hi\n[CONFIRMED] Move Loom · 2027-03-04 · 08:00–09:00',
        'Move these:\n\n[CONFIRMED] Move Lantern walk · 2027-03-02 · 07:00–08:00\nthanks',
      ]),
    ).toEqual([])
  })

  it('keeps a record line whole when it holds a line break of its own', () => {
    expect(
      confirmedSummaries(['[CONFIRMED] Move Loom · 2027-03-04 · 08:00–09:00\nMove Kiln check']),
    ).toEqual(['Move Loom · 2027-03-04 · 08:00–09:00\nMove Kiln check'])
  })
})

describe('hasConfirmedChange', () => {
  // The event as it is now: a confirmed move left it at 07:00–08:00.
  const NOW = { title: 'Lantern walk', date: '2027-03-02', time: '07:00–08:00' }

  it('is true when a confirmed move or change left the event as it is now', () => {
    const moved = 'Move Lantern walk · 2027-03-02 · 07:00–08:00 · Was 2027-03-02 09:00–10:00'
    expect(hasConfirmedChange(NOW, [moved])).toBe(true)
    const changed = 'Change Lantern walk · 2027-03-02 · 07:00–08:00 · Was 2027-03-02 09:00–10:00'
    expect(hasConfirmedChange(NOW, [changed])).toBe(true)
  })

  // Review of #1097 round 2: only a card that moved the event made a move,
  // so a later bulk move of an event whose other fields a card changed goes ahead.
  it('is false for a confirmed change that left the time alone', () => {
    const at = 'Change Lantern walk · 2027-03-02 · 07:00–08:00'
    expect(hasConfirmedChange(NOW, [`${at} · Location: Hall`])).toBe(false)
    expect(hasConfirmedChange(NOW, [`${at} · Mark done`])).toBe(false)
    expect(hasConfirmedChange(NOW, [`${at} · Description: Bring a lamp`])).toBe(false)
    expect(hasConfirmedChange(NOW, [at])).toBe(false)
  })

  it('reads a change clipped before its Was as one that may have moved the event', () => {
    expect(hasConfirmedChange(NOW, ['Change Lantern walk · 2027-03-02 · 07:00–08:00 · W…'])).toBe(
      true,
    )
    expect(hasConfirmedChange(NOW, ['Change Lantern walk · 2027-03-02 · 07:00–08:00 · L…'])).toBe(
      false,
    )
  })

  it('reads an event title holding a line break as the confirmed line wrote it', () => {
    const split = { ...NOW, title: 'Lantern\nwalk' }
    expect(hasConfirmedChange(split, ['Move Lantern walk · 2027-03-02 · 07:00–08:00'])).toBe(true)
  })

  it('is false for a change that left it elsewhere, another event, or a delete', () => {
    expect(hasConfirmedChange(NOW, ['Move Lantern walk · 2027-03-03 · 07:00–08:00'])).toBe(false)
    expect(hasConfirmedChange(NOW, ['Move Lantern walk · 2027-03-02 · 07:30–08:30'])).toBe(false)
    expect(hasConfirmedChange(NOW, ['Move Lantern walk two · 2027-03-02 · 07:00–08:00'])).toBe(
      false,
    )
    expect(hasConfirmedChange(NOW, ['Delete Lantern walk · 2027-03-02 · 07:00–08:00'])).toBe(false)
    expect(hasConfirmedChange(NOW, [])).toBe(false)
  })

  it('reads a summary the confirmed line clipped, before or after the times', () => {
    const tail = 'Move Lantern walk · 2027-03-02 · 07:00–08:00 · Was 2027-03-02 09:00'
    expect(hasConfirmedChange(NOW, [`${tail}…`])).toBe(true)
    expect(hasConfirmedChange(NOW, ['Move Lantern walk · 2027-03-02 · 07:0…'])).toBe(true)
    expect(hasConfirmedChange(NOW, ['Move Lantern walk · 2027-03-02 · 07:3…'])).toBe(false)
  })
})

const CARD = {
  entityType: 'event',
  entityId: '0b6f2a4e-1c3d-4e5f-8a7b-9c0d1e2f3a4b',
  operation: 'delete',
  action: 'Delete Lantern walk',
  date: '2027-03-02',
  time: '09:00–10:00',
  version: 'a'.repeat(64),
}
const MOVE_CARD = {
  ...CARD,
  operation: 'update',
  action: 'Move Lantern walk',
  time: '07:00–08:00',
  detail: 'Was 2027-03-02 09:00–10:00',
  changes: { startAt: '2027-03-02T12:00:00.000Z', endAt: '2027-03-02T13:00:00.000Z' },
}
const PROPOSAL = {
  cards: [CARD, MOVE_CARD],
  notes: ['Pottery · 2027-03-03 18:00 is fixed; you can change it yourself.'],
  leftOut: { fixed: ['e7'], done: [], unknown: [], mismatch: [], conflict: [], invalid: [] },
}

describe('changeProposalSummaries', () => {
  it("is one summary per card, in order, the way a single card's summary reads", () => {
    expect(changeProposalSummaries(PROPOSAL)).toEqual([
      'Delete Lantern walk · 2027-03-02 · 09:00–10:00',
      'Move Lantern walk · 2027-03-02 · 07:00–08:00 · Was 2027-03-02 09:00–10:00',
    ])
  })

  it('is empty for an error or any other shape', () => {
    expect(changeProposalSummaries({ error: 'x' })).toEqual([])
    expect(changeProposalSummaries(null)).toEqual([])
  })
})

describe('changeProposalForModel', () => {
  it('tells the model how many cards it drew and which refs were left out, never ids or versions', () => {
    expect(changeProposalForModel(PROPOSAL)).toEqual({ proposed: 2, leftOut: { fixed: ['e7'] } })
  })

  it('leaves out an empty leftOut', () => {
    const none = {
      ...PROPOSAL,
      leftOut: { fixed: [], done: [], unknown: [], mismatch: [], conflict: [], invalid: [] },
    }
    expect(changeProposalForModel(none)).toEqual({ proposed: 2 })
  })

  it('passes an error through', () => {
    expect(changeProposalForModel({ error: 'Nothing left' })).toEqual({ error: 'Nothing left' })
  })
})
