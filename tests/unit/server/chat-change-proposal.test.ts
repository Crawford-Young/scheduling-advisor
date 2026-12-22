import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// cybond-specs#60: proposeChanges draws one card per change it can make, the
// proposeAction card's own shape, and writes nothing. It resolves the refs
// through this turn's table, reads the caller's own rows once, and leaves out a
// fixed event, a move already made, an event it cannot find and a change the
// write would refuse, so "continue" after some cards were confirmed proposes
// only what is still left.

vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/server/chat-event-writes', () => ({
  CHAT_FIXED_REFUSAL: 'fixed',
  CHAT_GOAL_DONE_REFUSAL: 'goal',
}))
vi.mock('@/server/chat-action-writes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/chat-action-writes')>()),
  readChatTargets: vi.fn(),
}))

import { eventVersion, readChatTargets, type ChatTargetRow } from '@/server/chat-action-writes'
import { proposeChatChanges } from '@/server/chat-change-proposal'
import { contextClock } from '@/lib/chat/context-format'
import { createTurnRefs, type TurnRefs } from '@/lib/chat/turn-refs'

const ZONE = 'Europe/Berlin'
const clock = contextClock(new Date('2031-06-02T08:00:00Z'), ZONE)

function row(title: string, start: string, end: string | null, extra = {}): ChatTargetRow {
  return {
    title,
    startAt: new Date(start),
    endAt: end === null ? null : new Date(end),
    allDay: false,
    location: null,
    description: null,
    color: null,
    status: 'pending',
    fixed: false,
    details: null,
    ...extra,
  }
}

// Berlin is UTC+2 in June: 09:00 local is 07:00Z.
const ROWS: Record<string, ChatTargetRow> = {
  'id-1': row('Kite repair', '2031-06-03T07:00:00Z', '2031-06-03T08:00:00Z'),
  'id-2': row('Tide pool count', '2031-06-04T07:00:00Z', '2031-06-04T07:30:00Z'),
  'id-3': row('Choir warmup', '2031-06-05T16:00:00Z', '2031-06-05T17:00:00Z', { fixed: true }),
  'id-4': row('Seed swap', '2031-06-06T05:00:00Z', '2031-06-06T06:00:00Z'),
  'id-5': row('Harbour fair', '2031-06-07T00:00:00Z', null, { allDay: true }),
}

let refs: TurnRefs

/** A ref the call names, with the title the model expects it to have: e1 is id-1's. */
function named(ref: string, title?: string): { ref: string; title: string } {
  return { ref, title: title ?? ROWS[`id-${ref.slice(1)}`]?.title ?? 'Gone' }
}

function proposal(
  input: object,
  confirmed: readonly string[] = [],
): ReturnType<typeof proposeChatChanges> {
  return proposeChatChanges('u1', input, { refs, timeZone: ZONE, clock, confirmed })
}

const NONE_LEFT_OUT = { fixed: [], done: [], unknown: [], mismatch: [], conflict: [], invalid: [] }

beforeEach(() => {
  vi.clearAllMocks()
  refs = createTurnRefs()
  for (const id of Object.keys(ROWS)) refs.events.refFor(id)
  vi.mocked(readChatTargets).mockImplementation(
    async (_userId, ids) =>
      new Map(ids.filter((id) => id in ROWS).map((id) => [id, ROWS[id]!] as const)),
  )
})

describe('proposeChatChanges', () => {
  it('draws a delete card per deleted ref, shaped as a proposeAction card', async () => {
    const result = await proposal({ delete: [named('e1')] })
    expect(result).toEqual({
      cards: [
        {
          entityType: 'event',
          entityId: 'id-1',
          operation: 'delete',
          action: 'Delete Kite repair',
          date: '2031-06-03',
          time: '09:00–10:00',
          version: eventVersion(ROWS['id-1']!),
        },
      ],
      notes: [],
      leftOut: NONE_LEFT_OUT,
    })
  })

  it('draws a move card that starts the event at the time named, on its own day, keeping its length', async () => {
    const result = await proposal({ move: [{ to: '07:15', refs: [named('e2')] }] })
    expect(result).toMatchObject({
      cards: [
        {
          entityId: 'id-2',
          operation: 'update',
          action: 'Move Tide pool count',
          date: '2031-06-04',
          time: '07:15–07:45',
          detail: 'Was 2031-06-04 09:00–09:30',
          changes: { startAt: '2031-06-04T05:15:00.000Z', endAt: '2031-06-04T05:45:00.000Z' },
          version: eventVersion(ROWS['id-2']!),
        },
      ],
    })
  })

  it('moves to another day when the day is named', async () => {
    const result = await proposal({ move: [{ to: '2031-06-08 10:00', refs: [named('e1')] }] })
    expect(result).toMatchObject({
      cards: [{ date: '2031-06-08', time: '10:00–11:00' }],
    })
  })

  it('reads every row once, as the caller', async () => {
    await proposal({
      delete: [named('e1'), named('e2')],
      move: [{ to: '08:00', refs: [named('e4')] }],
    })
    expect(readChatTargets).toHaveBeenCalledExactlyOnceWith('u1', ['id-1', 'id-2', 'id-4'])
  })

  it('leaves out a fixed event, naming it in a note, and still draws the rest', async () => {
    const result = await proposal({ delete: [named('e3'), named('e1')] })
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-1' }],
      notes: ['Choir warmup · 2031-06-05 18:00–19:00 is fixed; you can change it yourself.'],
      leftOut: { fixed: ['e3'] },
    })
  })

  it('leaves out a move already made, so a second proposal never moves it twice', async () => {
    const result = await proposal({
      move: [
        { to: '09:00', refs: [named('e1')] },
        { to: '08:00', refs: [named('e2')] },
      ],
    })
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-2' }],
      notes: ['1 change already made, left out.'],
      leftOut: { done: ['e1'] },
    })
  })

  it('leaves out a ref this turn never gave and an event no longer there', async () => {
    refs.events.refFor('id-gone')
    const result = await proposal({
      delete: [named('e1'), named('e99'), named('e6'), named('not-a-ref')],
    })
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-1' }],
      notes: ['3 events not found, left out.'],
      leftOut: { unknown: ['e99', 'e6', 'not-a-ref'] },
    })
    expect(readChatTargets).toHaveBeenCalledExactlyOnceWith('u1', ['id-1', 'id-gone'])
  })

  it('leaves out an all-day move and an impossible one', async () => {
    const result = await proposal({
      move: [
        { to: '08:00', refs: [named('e1'), named('e5')] },
        { to: '2031-02-30 08:00', refs: [named('e2')] },
      ],
    })
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-1', operation: 'update' }],
      notes: ['2 changes that cannot be made, left out.'],
      leftOut: { invalid: ['e5', 'e2'] },
    })
  })

  // Review of #1097: items are judged in the order the call names them, its
  // deletes then each move group; the first change to an event wins.
  it('counts a second change to an event that drew a card as a conflict', async () => {
    const result = await proposal({
      delete: [named('e1')],
      move: [
        { to: '08:00', refs: [named('e1'), named('e2')] },
        { to: '10:00', refs: [named('e2')] },
      ],
    })
    expect(result).toMatchObject({
      cards: [
        { entityId: 'id-1', operation: 'delete' },
        { entityId: 'id-2', operation: 'update' },
      ],
      notes: ['2 conflicting changes, left out.'],
      leftOut: { ...NONE_LEFT_OUT, conflict: ['e1', 'e2'] },
    })
  })

  it('never counts again a ref the call named before and that was already left out', async () => {
    const result = await proposal({
      delete: [named('e3'), named('e42'), named('e5', 'Wrong')],
      move: [{ to: '08:00', refs: [named('e3'), named('e42'), named('e5', 'Wrong'), named('e1')] }],
    })
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-1' }],
      notes: [
        'Choir warmup · 2031-06-05 18:00–19:00 is fixed; you can change it yourself.',
        '1 event not found, left out.',
        '1 event not matching its title, left out.',
      ],
      leftOut: { ...NONE_LEFT_OUT, fixed: ['e3'], unknown: ['e42'], mismatch: ['e5'] },
    })
  })

  // cybond-specs#51 for the bulk tool: each ref carries the title the model
  // expects, checked as proposeAction checks it (case, spaces, NFC ignored).
  it('leaves out a ref whose event is not the one the model named, before any other check', async () => {
    const result = await proposal({
      delete: [named('e1', '  KITE   repair '), named('e2', 'Kite repair'), named('e3', 'Choir')],
      move: [{ to: '08:00', refs: [named('e4', 'Tide pool count')] }],
    })
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-1', operation: 'delete' }],
      notes: ['3 events not matching their titles, left out.'],
      leftOut: { ...NONE_LEFT_OUT, mismatch: ['e2', 'e3', 'e4'] },
    })
  })

  // Review of #1097: a relative shift ("an hour earlier") sent again on
  // "continue" names new times for the events already moved; a move confirmed
  // in this chat that still stands is left out whatever time the model sends.
  it('leaves out a move of an event a confirmed card in this chat already changed', async () => {
    const confirmed = [
      'Move Kite repair · 2031-06-03 · 09:00–10:00 · Was 2031-06-03 10:00–11:00',
      'Change Seed swap · 2031-06-06 · 07:00–08:00 · Was 2031-06-05 07:00–08:00 · Location: Barn',
    ]
    const result = await proposal(
      {
        move: [
          { to: '08:00', refs: [named('e1'), named('e2')] },
          { to: '06:00', refs: [named('e4')] },
        ],
      },
      confirmed,
    )
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-2', time: '08:00–08:30' }],
      notes: ['2 changes already made, left out.'],
      leftOut: { ...NONE_LEFT_OUT, done: ['e1', 'e4'] },
    })
  })

  // Review of #1097 round 2: a Change card that left the time alone made no
  // move, so a later bulk move of its event goes ahead.
  it('still moves an event a confirmed card changed without moving it', async () => {
    const result = await proposal(
      {
        move: [
          { to: '08:00', refs: [named('e2')] },
          { to: '06:00', refs: [named('e4')] },
        ],
      },
      [
        'Change Tide pool count · 2031-06-04 · 09:00–09:30 · Mark done',
        'Change Seed swap · 2031-06-06 · 07:00–08:00 · Location: Barn',
      ],
    )
    expect(result).toMatchObject({
      cards: [
        { entityId: 'id-2', time: '08:00–08:30' },
        { entityId: 'id-4', time: '06:00–07:00' },
      ],
      leftOut: NONE_LEFT_OUT,
    })
  })

  it('still moves an event whose confirmed change no longer stands, and still deletes one', async () => {
    const result = await proposal(
      { delete: [named('e1')], move: [{ to: '08:00', refs: [named('e2')] }] },
      [
        'Move Kite repair · 2031-06-03 · 09:00–10:00',
        'Move Tide pool count · 2031-06-04 · 10:00–10:30 · Was 2031-06-04 09:00–09:30',
      ],
    )
    expect(result).toMatchObject({
      cards: [
        { entityId: 'id-1', operation: 'delete' },
        { entityId: 'id-2', operation: 'update' },
      ],
      leftOut: NONE_LEFT_OUT,
    })
  })

  it('leaves out a move the write would refuse', async () => {
    const untitled = { ...ROWS['id-4']!, title: '' }
    vi.mocked(readChatTargets).mockResolvedValueOnce(
      new Map([
        ['id-1', ROWS['id-1']!],
        ['id-4', untitled],
      ]),
    )
    const result = await proposal({
      delete: [named('e1')],
      move: [{ to: '08:00', refs: [named('e4', '')] }],
    })
    expect(result).toMatchObject({ cards: [{ entityId: 'id-1' }], leftOut: { invalid: ['e4'] } })
  })

  it('answers an error, drawing nothing, when nothing is left to propose', async () => {
    const result = await proposal({
      delete: [named('e3')],
      move: [{ to: '09:00', refs: [named('e1')] }],
    })
    expect(result).toEqual({
      error:
        'No change left to propose. Choir warmup · 2031-06-05 18:00–19:00 is fixed; you can change it yourself. 1 change already made, left out.',
    })
  })

  it('reads nothing when no ref resolves', async () => {
    const result = await proposal({ delete: [named('e42')] })
    expect(result).toEqual({ error: 'No change left to propose. 1 event not found, left out.' })
    expect(readChatTargets).not.toHaveBeenCalled()
  })
})

describe('the module', () => {
  it('is plain: no directive; identity is the parameter', () => {
    const source = readFileSync(
      join(__dirname, '../../../src/server/chat-change-proposal.ts'),
      'utf8',
    )
    expect(source).not.toMatch(/['"]use (server|client)['"]/)
    expect(source).not.toMatch(/\bauth\(/)
  })
})
