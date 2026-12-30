import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockBatch = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({
  checkRateLimit: vi.fn(),
  UNAVAILABLE_MESSAGE: 'Cy is unavailable',
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: vi.fn() }))
vi.mock('@/server/session-walk', () => ({ readSessionWalk: vi.fn(), findWalkChat: vi.fn() }))
vi.mock('@/server/actions/check-ins', () => ({ saveCheckInChanges: vi.fn() }))
vi.mock('@/server/core/session-plan', () => ({ saveSessionPlanFor: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    insert: (table: unknown) => ({ values: (row: unknown) => ({ table, row }) }),
    batch: mockBatch,
    update: (table: unknown) => ({
      set: (set: object) => ({ where: (where: SQL) => mockUpdate({ table, set, where }) }),
    }),
  },
}))

import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { auth } from '@/auth'
import { conversations, messages } from '@/db/schema'
import { everyChange } from '@/lib/check-in-merge'
import { NO_TOKENS_ERROR } from '@/lib/day-check-in'
import type { PlanChangeProposal } from '@/lib/chat/plan-change'
import { buildPlanChangeProposal } from '@/lib/chat/plan-change-proposal'
import { WALK_REFUSALS, type SessionWalk } from '@/lib/chat/session-walk'
import { logger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { NOT_FOUND, PLAN_CHANGED } from '@/lib/refusals'
import type { CheckInResults, SessionItem, SessionPlan } from '@/lib/schemas/session-plan'
import { saveCheckInChanges } from '@/server/actions/check-ins'
import { saveSessionPlanFor } from '@/server/core/session-plan'
import { getTokenBalance } from '@/server/queries/tokens'
import { findWalkChat, readSessionWalk } from '@/server/session-walk'
import { saveWalkCheckIn, saveWalkPlanChange, startSessionWalk } from './session-walk'

const USER = 'user-1'
const EVENT = '11111111-1111-4111-8111-111111111111'
const START = '2026-12-26T09:00:00.000Z'
const DAY_MS = 24 * 60 * 60 * 1000

const WALK: SessionWalk = {
  eventId: EVENT,
  title: 'Strength',
  startAt: new Date(START),
  endAt: new Date('2026-12-26T10:00:00.000Z'),
  allDay: false,
  plan: {
    routes: [
      {
        id: 'main',
        name: 'Main',
        items: [{ id: 'jog', name: 'Jog', dose: { kind: 'duration', minutes: 20 }, cues: [] }],
      },
    ],
  },
  planVersion: 'v1',
  ownPlan: true,
  inSeries: false,
  checkedIn: false,
}

const walkIs = (over: Partial<SessionWalk> | null): void => {
  vi.mocked(readSessionWalk).mockResolvedValue(over === null ? null : { ...WALK, ...over })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok' as never)
  vi.mocked(getTokenBalance).mockResolvedValue(5)
  vi.mocked(saveCheckInChanges).mockResolvedValue({ data: { savedAt: START, results: [] } })
  mockBatch.mockResolvedValue([])
  mockUpdate.mockResolvedValue([])
  vi.mocked(findWalkChat).mockResolvedValue(null)
  walkIs({})
})

// A client-callable endpoint: identity is auth()'s alone, and nothing but the
// three functions may be reachable.
it('exports only async functions, and none takes a user id', () => {
  const source = readFileSync(join(import.meta.dirname, 'session-walk.ts'), 'utf8')
  expect(source.startsWith("'use server'")).toBe(true)
  const exported = source.match(/^export .*/gm)
  expect(exported).toHaveLength(3)
  for (const line of exported!) expect(line).toMatch(/^export async function \w+\((?!.*userId)/)
})

describe('startSessionWalk', () => {
  const startFailsWith = async (error: string): Promise<void> => {
    expect(await startSessionWalk(EVENT)).toEqual({ error })
    expect(mockBatch).not.toHaveBeenCalled()
  }

  it('opens a check-in chat tied to the session, both rows in one batch', async () => {
    const before = Date.now()
    const result = await startSessionWalk(EVENT)
    if (!('data' in result)) throw new Error('expected a chat')
    expect(readSessionWalk).toHaveBeenCalledWith(USER, EVENT)
    expect(checkRateLimit).toHaveBeenCalledWith(USER, { failClosed: true })
    expect(mockBatch).toHaveBeenCalledTimes(1)
    const [conversation, link] = mockBatch.mock.calls[0]![0] as [
      { table: unknown; row: { expiresAt: Date } },
      unknown,
    ]
    expect(conversation.table).toBe(conversations)
    expect(conversation.row).toMatchObject({
      id: result.data.id,
      userId: USER,
      type: 'check_in',
      title: 'Walk-through: Strength',
    })
    expect(conversation.row.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * DAY_MS)
    expect(link).toEqual({
      table: messages,
      row: { conversationId: result.data.id, role: 'session', content: EVENT },
    })
  })

  it('keeps the chat title within the length every title keeps', async () => {
    walkIs({ title: 'x'.repeat(200) })
    await startSessionWalk(EVENT)
    const [conversation] = mockBatch.mock.calls[0]![0] as [{ row: { title: string } }]
    expect(conversation.row.title).toHaveLength(60)
  })

  it('goes back to the walk this person already wrote in', async () => {
    vi.mocked(findWalkChat).mockResolvedValue({ id: 'conv-1', used: true })
    expect(await startSessionWalk(EVENT)).toEqual({ data: { id: 'conv-1' } })
    expect(findWalkChat).toHaveBeenCalledWith(USER, EVENT)
    expect(mockBatch).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('opens an unused one again as a new chat would be, instead of a second one', async () => {
    vi.mocked(findWalkChat).mockResolvedValue({ id: 'conv-1', used: false })
    const before = Date.now()
    expect(await startSessionWalk(EVENT)).toEqual({ data: { id: 'conv-1' } })
    expect(mockBatch).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    const { table, set, where } = mockUpdate.mock.calls[0]![0] as {
      table: unknown
      set: { title: string; expiresAt: Date; updatedAt: Date; model: SQL }
      where: SQL
    }
    expect(table).toBe(conversations)
    expect(set.title).toBe('Walk-through: Strength')
    expect(set.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 29 * DAY_MS)
    expect(set.updatedAt.getTime()).toBeGreaterThanOrEqual(before)
    expect(new PgDialect().sqlToQuery(set.model).sql).toBe('default')
    expect(new PgDialect().sqlToQuery(where)).toMatchObject({
      sql: '("conversations"."id" = $1 and "conversations"."user_id" = $2)',
      params: ['conv-1', USER],
    })
  })

  it('refuses a signed-out caller', async () => {
    vi.mocked(auth).mockResolvedValue(null as never)
    await startFailsWith('Unauthorized')
    expect(readSessionWalk).not.toHaveBeenCalled()
  })

  it.each([['not-an-id'], [undefined], [{ eventId: EVENT }]])(
    'refuses %j as an event id',
    async (input) => {
      expect(await startSessionWalk(input)).toEqual({ error: WALK_REFUSALS.gone })
      expect(readSessionWalk).not.toHaveBeenCalled()
    },
  )

  it('refuses with no token left', async () => {
    vi.mocked(getTokenBalance).mockResolvedValue(0)
    await startFailsWith(NO_TOKENS_ERROR)
  })

  it('refuses when the balance cannot be read', async () => {
    vi.mocked(getTokenBalance).mockRejectedValue(new Error('down'))
    await startFailsWith('Could not check your tokens')
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { userId: USER, errorName: 'Error' },
      'startSessionWalk balance read failed',
    )
  })

  it('refuses when the limiter is down or says no', async () => {
    vi.mocked(checkRateLimit).mockResolvedValueOnce('unavailable' as never)
    await startFailsWith('Cy is unavailable')
    vi.mocked(checkRateLimit).mockResolvedValueOnce('limited' as never)
    await startFailsWith('Too many requests')
  })

  it.each([
    ['gone or not theirs', null, WALK_REFUSALS.gone],
    ['checked in', { checkedIn: true }, WALK_REFUSALS.checkedIn],
    ['without a time', { startAt: null }, WALK_REFUSALS.untimed],
    ['without a plan', { plan: null }, WALK_REFUSALS.noPlan],
  ])('refuses a session that is %s, an earlier walk or not', async (_, over, error) => {
    vi.mocked(findWalkChat).mockResolvedValue({ id: 'conv-1', used: true })
    walkIs(over)
    await startFailsWith(error)
    expect(findWalkChat).not.toHaveBeenCalled()
  })

  it('says so when a read or the write fails', async () => {
    vi.mocked(readSessionWalk).mockRejectedValueOnce(new Error('down'))
    await startFailsWith('Failed to start the chat')
    mockBatch.mockRejectedValueOnce(new Error('down'))
    expect(await startSessionWalk(EVENT)).toEqual({ error: 'Failed to start the chat' })
    const logged = [{ userId: USER, eventId: EVENT, errorName: 'Error' }, 'startSessionWalk failed']
    expect(vi.mocked(logger.error).mock.calls).toEqual([logged, logged])
  })
})

describe('saveWalkCheckIn', () => {
  const RESULTS: CheckInResults = [
    { itemId: 'jog', status: 'done', actual: { kind: 'duration', minutes: 20 } },
  ]
  const CARD = {
    eventId: EVENT,
    startAt: START,
    planVersion: 'v1',
    routeId: 'main',
    results: RESULTS,
  }
  const refusesWith = async (refusal: object, input: unknown = CARD): Promise<void> => {
    expect(await saveWalkCheckIn(input)).toEqual(refusal)
    expect(saveCheckInChanges).not.toHaveBeenCalled()
  }

  it('saves through the session page’s own check-in action', async () => {
    expect(await saveWalkCheckIn(CARD)).toEqual({ data: { savedAt: START, results: [] } })
    expect(readSessionWalk).toHaveBeenCalledWith(USER, EVENT)
    expect(saveCheckInChanges).toHaveBeenCalledWith({
      eventId: EVENT,
      routeId: 'main',
      routeChanged: true,
      results: RESULTS,
      changed: everyChange(RESULTS),
    })
  })

  it('passes that action’s refusal on', async () => {
    vi.mocked(saveCheckInChanges).mockResolvedValue({ error: 'Too many requests' })
    expect(await saveWalkCheckIn(CARD)).toEqual({ error: 'Too many requests' })
  })

  it('refuses a signed-out caller', async () => {
    vi.mocked(auth).mockResolvedValue(null as never)
    await refusesWith({ error: 'Unauthorized' })
    expect(readSessionWalk).not.toHaveBeenCalled()
  })

  it.each([
    ['another field', { ...CARD, userId: 'user-2' }],
    ['no plan version', { ...CARD, planVersion: undefined }],
    ['a start that is no instant', { ...CARD, startAt: 'today' }],
    ['no input', null],
  ])('refuses %s', async (_, input) => {
    await refusesWith(
      { error: 'This card is not valid. Ask Cy to check it in again.', refused: 'changed' },
      input,
    )
    expect(readSessionWalk).not.toHaveBeenCalled()
  })

  // `refused` tells the card that trying again can't help, and whether there is
  // still a session to open.
  it.each([
    ['deleted, or not theirs', null, WALK_REFUSALS.gone, 'gone'],
    ['checked in since', { checkedIn: true }, WALK_REFUSALS.checkedIn, 'changed'],
    ['off the calendar’s times', { startAt: null }, WALK_REFUSALS.untimed, 'changed'],
    ['without its plan', { plan: null }, WALK_REFUSALS.noPlan, 'changed'],
    [
      'moved',
      { startAt: new Date('2026-12-27T09:00:00.000Z') },
      'This session has moved since Cy made this card. Ask Cy to check it in again.',
      'changed',
    ],
    [
      'on an edited plan',
      { planVersion: 'v2' },
      'The plan has changed since Cy made this card. Ask Cy to check it in again.',
      'changed',
    ],
  ])('saves nothing for a session that is %s', async (_, over, error, refused) => {
    walkIs(over)
    await refusesWith({ error, refused })
  })

  it('says so when the session cannot be read', async () => {
    vi.mocked(readSessionWalk).mockRejectedValue(new Error('down'))
    await refusesWith({ error: 'Failed to save check-in' })
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { userId: USER, eventId: EVENT, errorName: 'Error' },
      'saveWalkCheckIn read failed',
    )
  })
})

describe('saveWalkPlanChange', () => {
  const JOG: SessionItem = {
    id: 'jog',
    name: 'Jog',
    dose: { kind: 'duration', minutes: 20 },
    cues: [],
  }
  const PLANK: SessionItem = {
    id: 'plank',
    name: 'Plank',
    dose: { kind: 'hold', holds: 2, holdSec: 30 },
    cues: [],
  }
  const PLAN: SessionPlan = { routes: [{ id: 'main', name: 'Main', items: [JOG, PLANK] }] }
  const AFTER: SessionPlan = { routes: [{ id: 'main', name: 'Main', items: [JOG] }] }
  const made = buildPlanChangeProposal(
    { ...WALK, plan: PLAN },
    { changes: [{ item: 'i2', action: 'drop' }] },
  ) as PlanChangeProposal
  const CARD = {
    eventId: made.eventId,
    startAt: made.startAt,
    planVersion: made.planVersion,
    afterVersion: made.afterVersion,
    change: made.change,
    newIds: made.newIds,
  }
  const SAVED = { data: { success: true } }
  const PLAN_MOVED_ON = {
    error: 'The plan has changed since Cy made this card. Ask Cy for the change again.',
    refused: 'changed',
  }
  const refusesWith = async (refusal: object, input: unknown = CARD): Promise<void> => {
    expect(await saveWalkPlanChange(input)).toEqual(refusal)
    expect(saveSessionPlanFor).not.toHaveBeenCalled()
  }

  beforeEach(() => {
    vi.mocked(saveSessionPlanFor).mockResolvedValue({ data: { success: true } })
    vi.mocked(findWalkChat).mockResolvedValue({ id: 'conv-1', used: true })
    walkIs({ plan: PLAN })
  })

  it('makes the new plan from the stored one and saves it as the hand editor does', async () => {
    expect(await saveWalkPlanChange(CARD)).toEqual(SAVED)
    expect(readSessionWalk).toHaveBeenCalledWith(USER, EVENT)
    expect(findWalkChat).toHaveBeenCalledWith(USER, EVENT)
    expect(saveSessionPlanFor).toHaveBeenCalledTimes(1)
    expect(saveSessionPlanFor).toHaveBeenCalledWith(USER, {
      eventId: EVENT,
      base: PLAN,
      plan: AFTER,
    })
  })

  // A second tap, or a Retry after an answer that was lost.
  it.each([
    ['still as it was', {}],
    ['checked in since', { checkedIn: true }],
    ['moved since', { startAt: new Date('2026-12-27T09:00:00.000Z') }],
  ])(
    'answers saved, and writes nothing, when the change is in and the session is %s',
    async (_, over) => {
      walkIs({ plan: AFTER, planVersion: 'v2', ...over })
      expect(await saveWalkPlanChange(CARD)).toEqual(SAVED)
      expect(saveSessionPlanFor).not.toHaveBeenCalled()
    },
  )

  // A later save of the series would put its own plan back over this one.
  it("doesn't take a series' plan that reads the same for the change", async () => {
    walkIs({ plan: AFTER, planVersion: 'v2', ownPlan: false })
    await refusesWith(PLAN_MOVED_ON)
    walkIs({ plan: PLAN })
    vi.mocked(saveSessionPlanFor).mockImplementation(async () => {
      walkIs({ plan: AFTER, planVersion: 'v2', ownPlan: false })
      return { error: PLAN_CHANGED }
    })
    expect(await saveWalkPlanChange(CARD)).toEqual(PLAN_MOVED_ON)
  })

  it('refuses a signed-out or limited caller', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await refusesWith({ error: 'Unauthorized' })
    vi.mocked(checkRateLimit).mockResolvedValueOnce('limited' as never)
    await refusesWith({ error: 'Too many requests' })
    expect(readSessionWalk).not.toHaveBeenCalled()
  })

  const INVALID = {
    error: 'This card is not valid. Ask Cy for the change again.',
    refused: 'changed',
  }
  it.each([
    ['another field', { ...CARD, userId: 'user-2' }],
    ['a whole plan', { ...CARD, plan: AFTER }],
    ['a start that is no instant', { ...CARD, startAt: 'today' }],
    ['no input', null],
  ])('refuses %s', async (_, input) => {
    await refusesWith(INVALID, input)
    expect(readSessionWalk).not.toHaveBeenCalled()
  })

  it('refuses a session this person has no walk-through for', async () => {
    vi.mocked(findWalkChat).mockResolvedValue(null)
    await refusesWith(INVALID)
  })

  it('refuses a change the stored plan does not take, whatever the card said', async () => {
    const change = { changes: [{ item: 'i1', action: 'lower' as const, minutes: 45 }] }
    await refusesWith(
      {
        error:
          'That is harder than planned (Jog, 20 min). A change here keeps it as hard or makes it easier.',
        refused: 'changed',
      },
      { ...CARD, change },
    )
  })

  it.each([
    ['deleted, or not theirs', null, WALK_REFUSALS.gone, 'gone'],
    ['checked in since', { checkedIn: true }, WALK_REFUSALS.checkedIn, 'changed'],
    [
      'moved',
      { startAt: new Date('2026-12-27T09:00:00.000Z') },
      'This session has moved since Cy made this card. Ask Cy for the change again.',
      'changed',
    ],
    [
      'on an edited plan',
      { planVersion: 'v2' },
      'The plan has changed since Cy made this card. Ask Cy for the change again.',
      'changed',
    ],
  ])('saves nothing for a session that is %s', async (_, over, error, refused) => {
    walkIs(over === null ? null : { plan: PLAN, ...over })
    await refusesWith({ error, refused })
  })

  it('says why when the save itself finds the session gone or the plan changed', async () => {
    vi.mocked(saveSessionPlanFor).mockResolvedValueOnce({ error: NOT_FOUND })
    expect(await saveWalkPlanChange(CARD)).toEqual({ error: WALK_REFUSALS.gone, refused: 'gone' })
    vi.mocked(saveSessionPlanFor).mockResolvedValueOnce({ error: PLAN_CHANGED })
    expect(await saveWalkPlanChange(CARD)).toEqual({
      error: 'The plan has changed since Cy made this card. Ask Cy for the change again.',
      refused: 'changed',
    })
  })

  it('answers saved when another tap of the same card won the race', async () => {
    vi.mocked(saveSessionPlanFor).mockImplementation(async () => {
      walkIs({ plan: AFTER, planVersion: 'v2' })
      return { error: PLAN_CHANGED }
    })
    expect(await saveWalkPlanChange(CARD)).toEqual(SAVED)
  })

  it('passes another refusal on in words, and never a validation object', async () => {
    vi.mocked(saveSessionPlanFor).mockResolvedValueOnce({ error: 'These details can’t be read' })
    expect(await saveWalkPlanChange(CARD)).toEqual({ error: 'These details can’t be read' })
    vi.mocked(saveSessionPlanFor).mockResolvedValueOnce({ error: { fieldErrors: {} } })
    expect(await saveWalkPlanChange(CARD)).toEqual({ error: 'Failed to save the change' })
  })

  it('says so when a read or the write fails', async () => {
    vi.mocked(readSessionWalk).mockRejectedValueOnce(new Error('down'))
    await refusesWith({ error: 'Failed to save the change' })
    vi.mocked(saveSessionPlanFor).mockRejectedValueOnce(new Error('down'))
    expect(await saveWalkPlanChange(CARD)).toEqual({ error: 'Failed to save the change' })
    const logged = [
      { userId: USER, eventId: EVENT, errorName: 'Error' },
      'saveWalkPlanChange failed',
    ]
    expect(vi.mocked(logger.error).mock.calls).toEqual([logged, logged])
  })
})
