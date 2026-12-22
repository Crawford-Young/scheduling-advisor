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

function proposal(input: object): ReturnType<typeof proposeChatChanges> {
  return proposeChatChanges('u1', input, { refs, timeZone: ZONE, clock })
}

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
    const result = await proposal({ delete: ['e1'] })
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
      leftOut: { fixed: [], done: [], unknown: [], invalid: [] },
    })
  })

  it('draws a move card that starts the event at the time named, on its own day, keeping its length', async () => {
    const result = await proposal({ move: [{ to: '07:15', refs: ['e2'] }] })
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
    const result = await proposal({ move: [{ to: '2031-06-08 10:00', refs: ['e1'] }] })
    expect(result).toMatchObject({
      cards: [{ date: '2031-06-08', time: '10:00–11:00' }],
    })
  })

  it('reads every row once, as the caller', async () => {
    await proposal({ delete: ['e1', 'e2'], move: [{ to: '08:00', refs: ['e4'] }] })
    expect(readChatTargets).toHaveBeenCalledExactlyOnceWith('u1', ['id-1', 'id-2', 'id-4'])
  })

  it('leaves out a fixed event, naming it in a note, and still draws the rest', async () => {
    const result = await proposal({ delete: ['e3', 'e1'] })
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-1' }],
      notes: ['Choir warmup · 2031-06-05 18:00–19:00 is fixed; you can change it yourself.'],
      leftOut: { fixed: ['e3'] },
    })
  })

  it('leaves out a move already made, so a second proposal never moves it twice', async () => {
    const result = await proposal({
      move: [
        { to: '09:00', refs: ['e1'] },
        { to: '08:00', refs: ['e2'] },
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
    const result = await proposal({ delete: ['e1', 'e99', 'e6', 'not-a-ref'] })
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-1' }],
      notes: ['3 events not found, left out.'],
      leftOut: { unknown: ['e99', 'e6', 'not-a-ref'] },
    })
    expect(readChatTargets).toHaveBeenCalledExactlyOnceWith('u1', ['id-1', 'id-gone'])
  })

  it('leaves out a second change to the same event, an all-day move and an impossible one', async () => {
    const result = await proposal({
      delete: ['e1'],
      move: [
        { to: '08:00', refs: ['e1', 'e5'] },
        { to: '2031-02-30 08:00', refs: ['e2'] },
      ],
    })
    expect(result).toMatchObject({
      cards: [{ entityId: 'id-1', operation: 'delete' }],
      notes: ['3 changes that cannot be made, left out.'],
      leftOut: { invalid: ['e1', 'e5', 'e2'] },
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
    const result = await proposal({ delete: ['e1'], move: [{ to: '08:00', refs: ['e4'] }] })
    expect(result).toMatchObject({ cards: [{ entityId: 'id-1' }], leftOut: { invalid: ['e4'] } })
  })

  it('answers an error, drawing nothing, when nothing is left to propose', async () => {
    const result = await proposal({ delete: ['e3'], move: [{ to: '09:00', refs: ['e1'] }] })
    expect(result).toEqual({
      error:
        'No change left to propose. Choir warmup · 2031-06-05 18:00–19:00 is fixed; you can change it yourself. 1 change already made, left out.',
    })
  })

  it('reads nothing when no ref resolves', async () => {
    const result = await proposal({ delete: ['e42'] })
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
