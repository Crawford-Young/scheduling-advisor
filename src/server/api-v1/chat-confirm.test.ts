import { beforeEach, describe, expect, it, vi } from 'vitest'

// The answers around the writes: the chat's lock, failures, and repeats. What
// lands in the rows is in tests/integration/api-v1-chat-cards.pg.test.ts.
const m = vi.hoisted(() => ({
  reads: [] as unknown[],
  lock: vi.fn(),
  release: vi.fn(),
  inFlight: vi.fn(),
  createEvent: vi.fn(),
  createSeries: vi.fn(),
  logEntry: vi.fn(),
  confirmActions: vi.fn(),
  targets: vi.fn(),
  store: vi.fn(),
  bump: vi.fn(),
  logError: vi.fn(),
  defaults: vi.fn(),
}))

vi.mock('@/db', () => {
  const next = async () => {
    const rows = m.reads.shift()
    if (rows instanceof Error) throw rows
    return rows ?? []
  }
  const where = () => ({
    limit: next,
    then: (done: (rows: unknown) => unknown, fail: (error: unknown) => unknown) =>
      next().then(done, fail),
  })
  return { db: { select: () => ({ from: () => ({ where }) }) } }
})
vi.mock('@/lib/logger', () => ({ logger: { error: m.logError } }))
vi.mock('@/server/api-v1/endpoint', () => ({
  serveWrite: async (
    req: Request,
    _schema: unknown,
    write: (userId: string, body: unknown) => unknown,
  ) => write('u1', await req.json()),
  writtenResponse: (_route: unknown, data: unknown) => Response.json(data),
  refusalResponse: (answer: unknown) => Response.json(answer),
}))
vi.mock('@/server/chat-action-writes', () => ({
  confirmChatActions: m.confirmActions,
  readChatTargets: m.targets,
  eventVersion: (row: { version: string }) => row.version,
}))
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: m.lock,
  getChatTurnInFlight: m.inFlight,
}))
vi.mock('@/server/core/events', () => ({ createEventFor: m.createEvent }))
vi.mock('@/server/core/series', () => ({ createSeriesFor: m.createSeries }))
vi.mock('@/server/sharing-defaults', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/sharing-defaults')>()),
  getSharingDefaults: m.defaults,
}))
vi.mock('@/server/core/measure-entries', () => ({
  logMeasureEntryFor: m.logEntry,
  MEASURE_NOT_FOUND: 'Measure not found',
}))
vi.mock('@/server/queries/chat-turns', () => ({ storeUserTurn: m.store }))
vi.mock('@/server/queries/conversation-expiry', () => ({ bumpConversationExpiryForUser: m.bump }))
vi.mock('@/server/session-walk', () => ({ sessionLinkOf: () => 'link' }))

import { NOTHING_SAVED } from '@/lib/refusals'
import type { AnsweredChatCard } from '@/lib/api-v1/contract'
import { buildHabitProposal } from '@/lib/chat/habit-proposal'
import { confirmChatCards, confirmChatCardsFor } from './chat-confirm'

const CHAT = '3a000000-0000-4000-8000-00000000003a'
const CARD = '3b000000-0000-4000-8000-00000000003b'
const TARGET = '3c000000-0000-4000-8000-00000000003c'
const VERSION = 'a'.repeat(64)
const HERE = { sessionEventId: null }
const START = new Date('2027-07-07T16:00:00Z')
const END = new Date('2027-07-07T17:00:00Z')
const EVENT = { title: 'Row', date: '2027-07-07', start: '18:00', end: '19:00' }
const ADD: AnsweredChatCard = {
  id: CARD,
  kind: 'add_event',
  proposal: { ...EVENT, timeZone: 'UTC' },
}
const ENTRY: AnsweredChatCard = {
  id: CARD,
  kind: 'measure_entry',
  proposal: { measureId: TARGET, value: 5, date: '2027-07-01', timeZone: 'UTC' },
}
const PAGES = { id: TARGET, name: 'Pages', dimension: 'free', freeUnit: 'pages' }
const ROW = {
  id: TARGET,
  title: 'Row',
  startAt: START,
  endAt: END,
  allDay: false,
  status: 'pending',
  location: null,
  description: null,
  color: null,
  fixed: false,
  details: null as unknown,
  version: VERSION,
}

function change(changes: object, id = CARD): AnsweredChatCard {
  const shown = { action: 'Change Row' }
  const proposal = { operation: 'update', entityId: TARGET, version: VERSION, changes, shown }
  return { id, kind: 'change_event', proposal: { ...proposal, timeZone: 'UTC' } }
}

async function outcome(card: AnsweredChatCard, ...reads: unknown[]): Promise<unknown> {
  m.reads = [[HERE], [], ...reads]
  const answer = await confirmChatCardsFor('u1', CHAT, [card])
  return 'data' in answer ? answer.data.results[0]?.outcome : answer.refusal
}

beforeEach(() => {
  vi.resetAllMocks()
  m.lock.mockResolvedValue({ status: 'held', release: m.release })
  m.createEvent.mockResolvedValue({ data: {} })
  m.logEntry.mockResolvedValue({ data: { id: CARD } })
  m.targets.mockResolvedValue(new Map([[TARGET, ROW]]))
  m.confirmActions.mockResolvedValue({ results: [{ done: true }] })
})

describe('the chat', () => {
  it('answers the outcomes, or why there are none', async () => {
    m.reads = [[HERE], []]
    const ask = (): Request =>
      new Request('https://app.test', { method: 'POST', body: JSON.stringify({ cards: [ADD] }) })
    const saved = await confirmChatCards(ask(), CHAT)
    expect(await saved.json()).toEqual({ results: [{ id: CARD, outcome: 'done' }] })
    const refused = await confirmChatCards(ask(), CHAT)
    expect(await refused.json()).toEqual({ refusal: 'not_found' })
  })

  it('is found, locked and recorded under one id, however its letters are written', async () => {
    m.reads = [[HERE], []]
    await confirmChatCardsFor('u1', CHAT.toUpperCase(), [ADD])
    expect(m.lock).toHaveBeenCalledWith('u1', CHAT)
    expect(m.store).toHaveBeenCalledWith(CHAT, expect.any(String), CARD)
  })

  it('under no id is not there', async () => {
    expect(await confirmChatCardsFor('u1', 'no-id', [ADD])).toEqual({ refusal: 'not_found' })
  })

  it('of a session is for the website, and is not locked', async () => {
    m.reads = [[{ sessionEventId: TARGET }]]
    expect(await confirmChatCardsFor('u1', CHAT, [ADD])).toEqual({ refusal: 'website_only' })
    expect(m.lock).not.toHaveBeenCalled()
  })

  it.each([
    [CHAT, 'turn_in_flight'],
    [null, 'turn_in_flight'],
    [TARGET, 'turn_in_flight_elsewhere'],
  ])('saves nothing while a turn runs in %s', async (inFlight, refusal) => {
    m.lock.mockResolvedValue({ status: 'busy' })
    m.inFlight.mockResolvedValue(inFlight)
    expect(await outcome(ADD)).toBe(refusal)
    expect(m.createEvent).not.toHaveBeenCalled()
  })

  it('saves nothing when the lock cannot be asked', async () => {
    m.lock.mockResolvedValue({ status: 'unavailable' })
    expect(await outcome(ADD)).toBe('unavailable')
    expect(m.createEvent).not.toHaveBeenCalled()
  })

  it('is let go when reading it fails', async () => {
    m.reads = [[HERE], new Error('down')]
    await expect(confirmChatCardsFor('u1', CHAT, [ADD])).rejects.toThrow('down')
    expect(m.release).toHaveBeenCalledOnce()
  })
})

describe('a card', () => {
  it('that typed words were stored under is failed', async () => {
    m.reads = [[HERE], [{ id: CARD, content: 'Hello' }]]
    const answer = await confirmChatCardsFor('u1', CHAT, [ADD])
    expect(answer).toEqual({ data: { results: [{ id: CARD, outcome: 'failed' }] } })
    expect(m.createEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['[DENY] Row', 'declined'],
    ['[CONFIRMED] Row', 'done'],
  ])('recorded as %s stays %s', async (content, expected) => {
    m.reads = [[HERE], [{ id: CARD, content }]]
    const answer = await confirmChatCardsFor('u1', CHAT, [ADD])
    expect(answer).toEqual({ data: { results: [{ id: CARD, outcome: expected }] } })
    expect(m.createEvent).not.toHaveBeenCalled()
  })

  it('that cannot be read, or whose fields are refused, is invalid', async () => {
    expect(await outcome({ ...ADD, proposal: {} })).toBe('invalid')
    m.createEvent.mockResolvedValue({ error: { fieldErrors: {} } })
    expect(await outcome(ADD)).toBe('invalid')
    expect(m.store).not.toHaveBeenCalled()
  })

  it('is failed when its write throws, without its words in the log', async () => {
    m.createEvent.mockRejectedValue(new Error('Row'))
    expect(await outcome(ADD)).toBe('failed')
    expect(JSON.stringify(m.logError.mock.calls)).not.toContain('Row')
  })

  it('is failed when it was saved and not recorded', async () => {
    m.store.mockRejectedValue(new Error('down'))
    expect(await outcome(ADD)).toBe('failed')
    expect(m.createEvent).toHaveBeenCalledOnce()
  })

  it('is done when only the expiry of the chat could not be put off', async () => {
    m.bump.mockRejectedValue(new Error('down'))
    expect(await outcome(ADD)).toBe('done')
  })
})

describe('a series', () => {
  const repeats = { ...ADD, proposal: { ...ADD.proposal, recurrence: 'daily', recurrenceCount: 2 } }

  it('is made when there is none under the id of the card', async () => {
    m.createSeries.mockResolvedValue({ data: {} })
    expect(await outcome(repeats, [])).toBe('done')
    expect(m.createSeries).toHaveBeenCalledOnce()
  })

  it('that is there is done without a write', async () => {
    expect(await outcome(repeats, [{ id: CARD }])).toBe('done')
    expect(m.createSeries).not.toHaveBeenCalled()
  })
})

describe('a habit with details', () => {
  const NOTE = { kind: 'note', text: 'Bring a towel' }

  /** What is created for a habit proposed under one setting and confirmed under another. */
  async function stored(proposedOn: boolean, confirmedOn: boolean, block: object = NOTE) {
    const sessions = [{ day: 'Mon' as const, start: '18:00', minutes: 30 }]
    const input = { title: 'Swim', date: '2031-03-24', sessions, details: [{ ...NOTE, ...block }] }
    const built = buildHabitProposal(input, proposedOn)
    if (!built.ok) throw new Error(built.error)
    m.defaults.mockResolvedValue({ visibility: 'friends', shareDetails: confirmedOn })
    m.createSeries.mockResolvedValue({ data: {} })
    const proposal = { ...built.proposal, timeZone: 'UTC' }
    expect(await outcome({ id: CARD, kind: 'habit', proposal }, [])).toBe('done')
    return m.createSeries.mock.lastCall
  }

  it('proposed while details were shared is saved unshared once they are not', async () => {
    const [userId, input] = (await stored(true, false))!
    expect(userId).toBe('u1')
    expect(input).toMatchObject({ id: CARD, details: [{ shared: false }] })
    expect(m.defaults).toHaveBeenCalledWith('u1')
  })

  it('proposed while they were not stays unshared, and shared when that was asked for', async () => {
    expect((await stored(false, true))![1]).toMatchObject({ details: [{ shared: false }] })
    const asked = (await stored(false, false, { shared: true }))![1]
    expect(asked).toMatchObject({ details: [{ shared: true }] })
  })
})

describe('a measure entry', () => {
  it('is logged once, for a measure that is there', async () => {
    expect(await outcome(ENTRY, [])).toBe('missing')
    expect(await outcome(ENTRY, [PAGES], [{ id: CARD }])).toBe('done')
    expect(m.logEntry).not.toHaveBeenCalled()
    expect(await outcome(ENTRY, [PAGES], [])).toBe('done')
    expect(m.logEntry).toHaveBeenCalledOnce()
  })

  it.each([
    ['Measure not found', 'missing'],
    [NOTHING_SAVED, 'failed'],
    ['Pick a day', 'invalid'],
  ])('refused with %s is %s', async (error, expected) => {
    m.logEntry.mockResolvedValue({ error })
    expect(await outcome(ENTRY, [PAGES], [])).toBe(expected)
  })

  it('in a unit the measure does not take is invalid', async () => {
    const card = { ...ENTRY, proposal: { ...ENTRY.proposal, unit: 'kg' } }
    expect(await outcome(card, [PAGES])).toBe('invalid')
    expect(m.logEntry).not.toHaveBeenCalled()
  })
})

describe('a change', () => {
  it('is failed when the confirm limit is reached, and refused as the write says', async () => {
    m.confirmActions.mockResolvedValue({ refused: 'failed' })
    expect(await outcome(change({ title: 'Rows' }))).toBe('failed')
    m.confirmActions.mockResolvedValue({ results: [{ refused: 'goal' }] })
    expect(await outcome(change({ title: 'Rows' }))).toBe('goal')
  })

  it('is worded from the event as it was', async () => {
    expect(await outcome(change({ title: 'Rows' }))).toBe('done')
    expect(m.store.mock.calls[0]?.[1]).toContain('[CONFIRMED] Change Row')
  })

  it('keeps its own answer beside one that is settled', async () => {
    const gone = change({ title: 'Rows' }, TARGET)
    const proposal = { ...gone.proposal, entityId: CHAT }
    m.reads = [[HERE], []]
    const cards = [{ ...gone, proposal }, change({ title: 'Rows' })]
    expect(await confirmChatCardsFor('u1', CHAT, cards)).toEqual({
      data: {
        results: [
          { id: TARGET, outcome: 'missing' },
          { id: CARD, outcome: 'done' },
        ],
      },
    })
    expect(m.confirmActions.mock.calls[0]?.[1]).toHaveLength(1)
  })

  it('to a gone event is missing, and to a fixed one that changed fixed', async () => {
    m.targets.mockResolvedValue(new Map())
    expect(await outcome(change({ title: 'Rows' }))).toBe('missing')
    m.targets.mockResolvedValue(new Map([[TARGET, { ...ROW, version: 'b', fixed: true }]]))
    expect(await outcome(change({ title: 'Rows' }))).toBe('fixed')
  })

  it('that deletes an event changed since is changed', async () => {
    m.targets.mockResolvedValue(new Map([[TARGET, { ...ROW, version: 'b' }]]))
    const card = change({})
    const { entityId, version, timeZone } = card.proposal as Record<string, unknown>
    const shown = { action: 'Delete Row' }
    const sent = { operation: 'delete', entityId, version, timeZone, shown }
    expect(await outcome({ ...card, proposal: sent })).toBe('changed')
    m.targets.mockResolvedValue(new Map([[TARGET, ROW]]))
    expect(await outcome({ ...card, proposal: sent })).toBe('done')
  })

  const BLOCK = { id: 'n1', kind: 'note', text: 'Bring the book', shared: false }
  const ALL = {
    title: 'Rows',
    startAt: START.toISOString(),
    endAt: END.toISOString(),
    allDay: true,
    status: 'completed',
    location: '',
    addDetails: [BLOCK],
  }
  const HELD = {
    ...ROW,
    title: 'Rows',
    allDay: true,
    status: 'completed',
    details: [BLOCK],
    version: 'b',
  }

  it('the event already holds is done without a write', async () => {
    m.targets.mockResolvedValue(new Map([[TARGET, HELD]]))
    expect(await outcome(change(ALL))).toBe('done')
    expect(m.confirmActions).not.toHaveBeenCalled()
    expect(m.store).toHaveBeenCalledWith(CHAT, '[CONFIRMED] Change Row', CARD)
  })

  it.each([
    ['title', 'Row'],
    ['startAt', END],
    ['endAt', START],
    ['allDay', false],
    ['status', 'pending'],
    ['location', 'Lake'],
    ['details', null],
  ])('is changed when the %s of the event is another', async (field, value) => {
    m.targets.mockResolvedValue(new Map([[TARGET, { ...HELD, [field]: value }]]))
    expect(await outcome(change(ALL))).toBe('changed')
    expect(m.confirmActions).not.toHaveBeenCalled()
  })
})
