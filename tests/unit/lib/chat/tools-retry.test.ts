import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatTargetRow } from '@/server/chat-action-writes'

// A Retry of a cut-off reply never repeats a write (docs/agents/chat.md): each
// tool that writes, or draws the card that does, against what the first try
// already saved. The reads are faked here; tests/integration/chat-retry.pg.test.ts
// holds their SQL.

vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/server/queries/series', () => ({ getSeriesForUser: vi.fn() }))
vi.mock('@/server/queries/events', () => ({ getUserEvents: vi.fn() }))
vi.mock('@/server/queries/cy-goals', () => ({
  getCyEntriesSince: vi.fn(),
  getCyGoals: vi.fn(),
  getCyMeasure: vi.fn(),
}))
vi.mock('@/server/queries/cy-templates', () => ({
  getCyTemplates: vi.fn(),
  applyCyTemplate: vi.fn(),
}))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/chat-event-writes', () => ({
  CHAT_FIXED_REFUSAL: 'That event is fixed; you can change it yourself.',
  CHAT_GOAL_DONE_REFUSAL: 'That event marks one of your goals as done.',
  updateChatEvent: vi.fn(),
  deleteChatEvent: vi.fn(),
}))
vi.mock('@/server/sharing-defaults', () => ({
  getSharingDefaults: vi.fn(),
}))
vi.mock('@/server/google-import/on-read', () => ({ syncAfterRead: vi.fn() }))
vi.mock('@/server/queries/chat-retry', () => ({
  readChangesSince: vi.fn(),
  savedEventSince: vi.fn(),
  savedSeriesSince: vi.fn(),
  eventUpdatedAt: vi.fn(),
}))
vi.mock('@/server/chat-action-writes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/chat-action-writes')>()),
  readChatTarget: vi.fn(),
  readChatTargets: vi.fn(),
}))

import { createEvent } from '@/server/actions/events'
import { createEvents } from '@/server/actions/chat-mutations'
import { readChatTarget, readChatTargets } from '@/server/chat-action-writes'
import { deleteChatEvent, updateChatEvent } from '@/server/chat-event-writes'
import { getCyEntriesSince, getCyMeasure } from '@/server/queries/cy-goals'
import { eventUpdatedAt, savedEventSince, savedSeriesSince } from '@/server/queries/chat-retry'
import { getSharingDefaults } from '@/server/sharing-defaults'
import { buildChatTools, type ChatToolSet } from '@/lib/chat/tools'
import { createTurnRefs, type TurnRefs } from '@/lib/chat/turn-refs'

const USER = 'u1'
const ZONE = 'America/New_York'
const STARTED_MS = Date.parse('2026-06-08T12:00:00Z')
const SINCE = new Date('2026-06-08T11:55:00Z')
const BEFORE = new Date('2026-06-08T11:00:00Z')
const AFTER = new Date('2026-06-08T11:56:00Z')
const RUN_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const LUNCH_ID = '1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e'
const SAVED_ID = '2c3d4e5f-6a7b-4c8d-8e9f-1a2b3c4d5e6f'
const MEASURE_ID = '3d4e5f6a-7b8c-4d9e-9f0a-2b3c4d5e6f7a'
const RUN_REF = 'e1'
const LUNCH_REF = 'e2'
const FIXED = 'That event is fixed; you can change it yourself.'

const RUN: ChatTargetRow = {
  title: 'Morning run',
  startAt: new Date('2026-06-09T11:00:00Z'),
  endAt: new Date('2026-06-09T12:00:00Z'),
  allDay: false,
  location: null,
  description: null,
  color: null,
  status: 'pending',
  fixed: false,
  details: [],
}
const NAMED_RUN = {
  entityType: 'event',
  entityId: RUN_REF,
  expectedTitle: 'Morning run',
  expectedStart: '2026-06-09 07:00',
}
const WATER = { id: 'n1', kind: 'note', text: 'Bring water' }
const KEYS = { id: 'n2', kind: 'note', text: 'Take the keys' }

interface Runnable {
  execute(input: unknown, options: unknown): Promise<unknown>
  toModelOutput(args: { input: unknown; output: unknown }): { value: unknown }
}

let refs: TurnRefs

function toolOf(name: keyof ChatToolSet, retry: boolean, legacyConfirm = false): Runnable {
  const turn = { legacyConfirm, confirmed: [], ...(retry && { retry: { since: SINCE } }) }
  return buildChatTools(USER, ZONE, STARTED_MS, refs, turn)[name] as unknown as Runnable
}

const onRetry = (name: keyof ChatToolSet, input: unknown): Promise<unknown> =>
  toolOf(name, true).execute(input, {})

const onFreshTurn = (name: keyof ChatToolSet, input: unknown): Promise<unknown> =>
  toolOf(name, false).execute(input, {})

/** The answer drew no card, and the model reads it as done, not as an error. */
function expectDone(name: keyof ChatToolSet, input: unknown, output: unknown): string {
  expect(output).toEqual({ error: expect.any(String), alreadyDone: true })
  const text = (output as { error: string }).error
  expect(toolOf(name, true).toModelOutput({ input, output }).value).toEqual({ alreadyDone: text })
  return text
}

beforeEach(() => {
  vi.resetAllMocks()
  refs = createTurnRefs()
  refs.events.refFor(RUN_ID)
  refs.events.refFor(LUNCH_ID)
  vi.mocked(getSharingDefaults).mockResolvedValue({ visibility: 'private', shareDetails: false })
  vi.mocked(savedEventSince).mockResolvedValue(null)
  vi.mocked(savedSeriesSince).mockResolvedValue(null)
  vi.mocked(getCyEntriesSince).mockResolvedValue([])
  vi.mocked(eventUpdatedAt).mockResolvedValue(BEFORE)
})

describe('direct writes on a Retry', () => {
  const cases = [
    ['createEvent', { title: 'Swim' }, createEvent],
    ['createEvents', { events: [{ title: 'Swim' }] }, createEvents],
    ['updateEvent', { ...NAMED_RUN, id: RUN_REF, title: 'Swim' }, updateChatEvent],
    ['deleteEvent', { ...NAMED_RUN, id: RUN_REF }, deleteChatEvent],
  ] as const

  it.each(cases)('%s writes nothing, a [CONFIRM] turn included', async (name, input, write) => {
    const result = await toolOf(name, true, true).execute(input, {})

    expect(result).toEqual({ error: expect.stringContaining('proposeEvent') })
    expect((result as { error: string }).error).toContain('proposeAction')
    expect(write).not.toHaveBeenCalled()
    expect(readChatTarget).not.toHaveBeenCalled()
  })
})

describe('proposeEvent on a Retry: one event', () => {
  const SWIM = { title: 'Swim', date: '2026-06-09', start: '07:00', end: '08:00' }
  const SAVED = {
    id: SAVED_ID,
    title: 'Swim',
    startAt: new Date('2026-06-09T11:00:00Z'),
    endAt: new Date('2026-06-09T12:30:00Z'),
    allDay: false,
    seriesId: null,
  }

  it('repeat: the same title and start is already done, and names the saved start and end', async () => {
    vi.mocked(savedEventSince).mockResolvedValue(SAVED)

    const text = expectDone('proposeEvent', SWIM, await onRetry('proposeEvent', SWIM))

    expect(savedEventSince).toHaveBeenCalledWith(USER, SINCE, {
      title: 'Swim',
      startAt: new Date('2026-06-09T11:00:00Z'),
    })
    expect(text).toContain('[e3] Swim')
    expect(text).toContain('2026-06-09 07:00 to 2026-06-09 08:30')
  })

  it('repeat: a saved event with no end is named by its start', async () => {
    vi.mocked(savedEventSince).mockResolvedValue({ ...SAVED, endAt: null })

    const text = expectDone('proposeEvent', SWIM, await onRetry('proposeEvent', SWIM))

    expect(text).toContain('[e3] Swim · 2026-06-09 07:00.')
  })

  it('repeat: a start the clocks skip is looked up where the card saved it', async () => {
    // New York, 2026-03-08: 02:30 does not exist, and the card saves 03:30.
    await onRetry('proposeEvent', { ...SWIM, date: '2026-03-08', start: '02:30', end: '04:00' })

    expect(savedEventSince).toHaveBeenCalledWith(USER, SINCE, {
      title: 'Swim',
      startAt: new Date('2026-03-08T07:30:00Z'),
    })
  })

  it('different: another event still draws its card', async () => {
    expect(await onRetry('proposeEvent', SWIM)).toEqual(SWIM)
  })

  it('different: an all-day event saved at that instant is not this timed one', async () => {
    vi.mocked(savedEventSince).mockResolvedValue({ ...SAVED, allDay: true })

    expect(await onRetry('proposeEvent', SWIM)).toEqual(SWIM)
  })

  it('a fresh message never looks: the same event draws its card', async () => {
    vi.mocked(savedEventSince).mockResolvedValue(SAVED)

    expect(await onFreshTurn('proposeEvent', SWIM)).toEqual(SWIM)
    expect(savedEventSince).not.toHaveBeenCalled()
  })
})

describe('proposeEvent on a Retry: a series', () => {
  // 2026-06-09 is a Tuesday.
  const WEEKLY = {
    title: 'Swim',
    date: '2026-06-09',
    start: '07:00',
    end: '08:00',
    recurrence: 'weekly',
    recurrenceDays: ['Tue', 'Thu'],
    recurrenceCount: 4,
  }
  const SAVED = {
    id: SAVED_ID,
    title: 'Swim',
    freq: 'weekly' as const,
    weekdays: [2, 4],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 90,
    until: null,
    startsAt: new Date('2026-06-09T11:00:00Z'),
  }

  it('repeat: the same title and pattern is already done, whatever its length or end', async () => {
    vi.mocked(savedSeriesSince).mockResolvedValue(SAVED)

    const text = expectDone('proposeEvent', WEEKLY, await onRetry('proposeEvent', WEEKLY))

    expect(savedSeriesSince).toHaveBeenCalledWith(USER, SINCE, {
      title: 'Swim',
      freq: 'weekly',
      weekdays: [2, 4],
      startMinutes: 420,
      startsAt: new Date('2026-06-09T11:00:00Z'),
    })
    expect(savedEventSince).not.toHaveBeenCalled()
    expect(text).toContain('[s1] Swim')
    expect(text).toContain('first on 2026-06-09 07:00')
  })

  it.each([undefined, []])("weekly with days %j looks for the date's own weekday", async (days) => {
    await onRetry('proposeEvent', { ...WEEKLY, recurrenceDays: days })

    expect(vi.mocked(savedSeriesSince).mock.calls[0]![2].weekdays).toEqual([2])
  })

  it('different: another pattern still draws its card', async () => {
    const daily = { ...WEEKLY, recurrence: 'daily' }

    expect(await onRetry('proposeEvent', daily)).toEqual(daily)
    expect(vi.mocked(savedSeriesSince).mock.calls[0]![2].weekdays).toBeNull()
  })

  it('monthly: the same day of the month is a repeat, an nth weekday is not', async () => {
    const monthly = { ...WEEKLY, recurrence: 'monthly', recurrenceDays: undefined }
    const saved = { ...SAVED, freq: 'monthly' as const, weekdays: null, dayOfMonth: 9 }
    vi.mocked(savedSeriesSince).mockResolvedValueOnce(saved)
    expectDone('proposeEvent', monthly, await onRetry('proposeEvent', monthly))

    vi.mocked(savedSeriesSince).mockResolvedValueOnce({
      ...saved,
      dayOfMonth: null,
      nthOrdinal: 2,
      nthWeekday: 2,
    })
    expect(await onRetry('proposeEvent', monthly)).toEqual(monthly)
  })
})

describe('proposeAction on a Retry: an update', () => {
  const update = (changes: object) => ({ ...NAMED_RUN, operation: 'update', changes })
  const EVERY_FIELD = {
    title: 'Morning run',
    startAt: '2026-06-09T11:00:00Z',
    endAt: '2026-06-09T12:00:00Z',
    allDay: false,
    location: '',
    status: 'pending',
  }

  it('repeat: every requested value is already there', async () => {
    vi.mocked(readChatTarget).mockResolvedValue(RUN)
    const input = update(EVERY_FIELD)

    expectDone('proposeAction', input, await onRetry('proposeAction', input))
  })

  it('partial: one field still differs, so the whole change draws its card', async () => {
    vi.mocked(readChatTarget).mockResolvedValue(RUN)
    const changes = { ...EVERY_FIELD, location: 'Park' }

    expect(await onRetry('proposeAction', update(changes))).toMatchObject({
      operation: 'update',
      entityId: RUN_ID,
      changes,
    })
  })

  it('repeat: details added since the question are not added twice', async () => {
    vi.mocked(readChatTarget).mockResolvedValue({ ...RUN, details: [WATER] })
    vi.mocked(eventUpdatedAt).mockResolvedValue(AFTER)
    const input = update({ addDetails: [{ ...WATER, id: 'other' }] })

    expectDone('proposeAction', input, await onRetry('proposeAction', input))
  })

  it('partial: only the details still missing are added', async () => {
    vi.mocked(readChatTarget).mockResolvedValue({ ...RUN, details: [WATER] })
    vi.mocked(eventUpdatedAt).mockResolvedValue(SINCE)

    const card = await onRetry(
      'proposeAction',
      update({ addDetails: [{ ...WATER, id: 'a' }, KEYS] }),
    )

    expect((card as { changes: { addDetails: unknown[] } }).changes.addDetails).toEqual([
      expect.objectContaining({ text: 'Take the keys' }),
    ])
  })

  it('partial: details are there, so only the other fields are proposed', async () => {
    vi.mocked(readChatTarget).mockResolvedValue({ ...RUN, details: [WATER] })
    vi.mocked(eventUpdatedAt).mockResolvedValue(AFTER)

    const card = await onRetry(
      'proposeAction',
      update({ location: 'Park', addDetails: [{ ...WATER, id: 'a' }] }),
    )

    expect((card as { changes: unknown }).changes).toEqual({ location: 'Park' })
  })

  it.each([
    ['last written before the question', BEFORE],
    ['with no row left to date', null],
  ])('different: equal details on an event %s are added', async (_when, updatedAt) => {
    vi.mocked(readChatTarget).mockResolvedValue({ ...RUN, details: [WATER] })
    vi.mocked(eventUpdatedAt).mockResolvedValue(updatedAt)

    const card = await onRetry('proposeAction', update({ addDetails: [{ ...WATER, id: 'a' }] }))

    expect((card as { changes: { addDetails: unknown[] } }).changes.addDetails).toHaveLength(1)
  })

  it('stored details that cannot be read are still refused', async () => {
    vi.mocked(readChatTarget).mockResolvedValue({ ...RUN, details: 'broken' })
    vi.mocked(eventUpdatedAt).mockResolvedValue(AFTER)

    expect(await onRetry('proposeAction', update({ addDetails: [WATER] }))).toEqual({
      error: expect.stringContaining('stored details are invalid'),
    })
  })

  it('a fixed event is refused before the check, though every value is there', async () => {
    vi.mocked(readChatTarget).mockResolvedValue({ ...RUN, fixed: true })

    expect(await onRetry('proposeAction', update(EVERY_FIELD))).toEqual({ error: FIXED })
  })

  it('an update of an event that is gone is still not found', async () => {
    expect(await onRetry('proposeAction', update({ title: 'Swim' }))).toEqual({
      error: 'Not found',
    })
  })

  it('a fresh message draws the card, though every value is there', async () => {
    vi.mocked(readChatTarget).mockResolvedValue(RUN)

    expect(await onFreshTurn('proposeAction', update(EVERY_FIELD))).toHaveProperty('version')
  })
})

describe('proposeAction on a Retry: a delete', () => {
  const REMOVE = { ...NAMED_RUN, operation: 'delete' }

  it('repeat: an event that is gone is already deleted, not an error', async () => {
    const text = expectDone('proposeAction', REMOVE, await onRetry('proposeAction', REMOVE))

    expect(text).toMatch(/already deleted/i)
  })

  it('different: an event still there draws its card', async () => {
    vi.mocked(readChatTarget).mockResolvedValue(RUN)

    expect(await onRetry('proposeAction', REMOVE)).toMatchObject({ operation: 'delete' })
  })

  it('a fixed event is still refused', async () => {
    vi.mocked(readChatTarget).mockResolvedValue({ ...RUN, fixed: true })

    expect(await onRetry('proposeAction', REMOVE)).toEqual({ error: FIXED })
  })

  it('a ref this turn never gave keeps its answer, and a fresh message its Not found', async () => {
    const unknown = await onRetry('proposeAction', { ...REMOVE, entityId: 'e99' })

    expect(unknown).toEqual({ error: expect.any(String) })
    expect(await onFreshTurn('proposeAction', REMOVE)).toEqual({ error: 'Not found' })
  })
})

describe('proposeChanges on a Retry', () => {
  const run = { ref: RUN_REF, title: 'Morning run' }
  const lunch = { ref: LUNCH_REF, title: 'Lunch' }
  const LUNCH = { ...RUN, title: 'Lunch', startAt: new Date('2026-06-09T16:00:00Z'), endAt: null }

  it('repeat: a delete that is gone and a move already made are done', async () => {
    vi.mocked(readChatTargets).mockResolvedValue(new Map([[LUNCH_ID, LUNCH]]))
    const input = { delete: [run], move: [{ to: '12:00', refs: [lunch] }] }

    const text = expectDone('proposeChanges', input, await onRetry('proposeChanges', input))

    expect(text).toContain('2 changes already made')
  })

  it('partial: what is gone is done, and the rest draws its cards', async () => {
    vi.mocked(readChatTargets).mockResolvedValue(new Map([[LUNCH_ID, LUNCH]]))

    expect(await onRetry('proposeChanges', { delete: [run, lunch] })).toMatchObject({
      cards: [{ entityId: LUNCH_ID, operation: 'delete' }],
      leftOut: { done: [RUN_REF], unknown: [] },
    })
  })

  it('different: a move of an event that is gone, or a ref never given, is not found', async () => {
    vi.mocked(readChatTargets).mockResolvedValue(new Map())

    const result = await onRetry('proposeChanges', {
      delete: [{ ref: 'e99', title: 'Lunch' }],
      move: [{ to: '12:00', refs: [run] }],
    })

    expect(result).toEqual({ error: expect.stringContaining('2 events not found') })
  })

  it('a fixed event is still left out as fixed', async () => {
    vi.mocked(readChatTargets).mockResolvedValue(new Map([[RUN_ID, { ...RUN, fixed: true }]]))

    expect(await onRetry('proposeChanges', { delete: [run] })).toEqual({
      error: expect.stringContaining('is fixed'),
    })
  })

  it('a fresh message still counts a delete that is gone as not found', async () => {
    vi.mocked(readChatTargets).mockResolvedValue(new Map())

    expect(await onFreshTurn('proposeChanges', { delete: [run] })).toEqual({
      error: expect.stringContaining('1 event not found'),
    })
  })
})

describe('proposeMeasureEntry on a Retry', () => {
  const LOGGED = {
    measureId: MEASURE_ID,
    measureName: 'Reading',
    value: 30,
    localDate: '2026-06-08',
    amount: '30',
  }

  it.each([
    ['another value', { value: 31 }],
    ['another day', { localDate: '2026-06-07' }],
    ['another measure', { measureId: 'other' }],
  ])('an entry logged since with %s is no repeat: the card is drawn', async (_what, other) => {
    vi.mocked(getCyEntriesSince).mockResolvedValue([{ ...LOGGED, ...other }])

    expect(await onRetry('proposeMeasureEntry', INPUT)).not.toHaveProperty('alreadyDone')
  })

  const INPUT = { measureId: MEASURE_ID, value: 30, date: '2026-06-08' }
  const PROPOSAL = {
    measureId: MEASURE_ID,
    measureName: 'Reading',
    value: 30,
    date: '2026-06-08',
    amount: expect.any(String),
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: STARTED_MS, toFake: ['Date'] })
    vi.mocked(getCyMeasure).mockResolvedValue({
      id: MEASURE_ID,
      name: 'Reading',
      dimension: 'duration',
      freeUnit: null,
    } as never)
    return () => vi.useRealTimers()
  })

  it('repeat: the same value on the same day is already logged', async () => {
    vi.mocked(getCyEntriesSince).mockResolvedValue([LOGGED])

    const text = expectDone(
      'proposeMeasureEntry',
      INPUT,
      await onRetry('proposeMeasureEntry', INPUT),
    )

    expect(getCyEntriesSince).toHaveBeenCalledWith(SINCE)
    expect(text).toContain('Reading')
  })

  it('different: another value draws its card, and the model reads it whole', async () => {
    const output = await onRetry('proposeMeasureEntry', INPUT)

    expect(output).toEqual(PROPOSAL)
    expect(
      toolOf('proposeMeasureEntry', true).toModelOutput({ input: INPUT, output }).value,
    ).toEqual(PROPOSAL)
  })

  it('a refused value keeps its refusal', async () => {
    const result = await onRetry('proposeMeasureEntry', { ...INPUT, date: '2020-01-01' })

    expect(result).toEqual({ error: expect.any(String) })
    expect(getCyEntriesSince).not.toHaveBeenCalled()
  })

  it('a fresh message never looks', async () => {
    expect(await onFreshTurn('proposeMeasureEntry', INPUT)).toEqual(PROPOSAL)
    expect(getCyEntriesSince).not.toHaveBeenCalled()
  })
})
