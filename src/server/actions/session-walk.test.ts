import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockBatch = vi.hoisted(() => vi.fn())
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({
  checkRateLimit: vi.fn(),
  UNAVAILABLE_MESSAGE: 'Cy is unavailable',
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: vi.fn() }))
vi.mock('@/server/session-walk', () => ({ readSessionWalk: vi.fn() }))
vi.mock('@/server/actions/check-ins', () => ({ saveCheckIn: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    insert: (table: unknown) => ({ values: (row: unknown) => ({ table, row }) }),
    batch: mockBatch,
  },
}))

import { auth } from '@/auth'
import { conversations, messages } from '@/db/schema'
import { NO_TOKENS_ERROR } from '@/lib/day-check-in'
import { WALK_REFUSALS, type SessionWalk } from '@/lib/chat/session-walk'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { saveCheckIn } from '@/server/actions/check-ins'
import { getTokenBalance } from '@/server/queries/tokens'
import { readSessionWalk } from '@/server/session-walk'
import { saveWalkCheckIn, startSessionWalk } from './session-walk'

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
  vi.mocked(saveCheckIn).mockResolvedValue({ data: { savedAt: START } })
  mockBatch.mockResolvedValue([])
  walkIs({})
})

// A client-callable endpoint: identity is auth()'s alone, and nothing but the
// two functions may be reachable.
it('exports only async functions, and none takes a user id', () => {
  const source = readFileSync(join(import.meta.dirname, 'session-walk.ts'), 'utf8')
  expect(source.startsWith("'use server'")).toBe(true)
  const exported = source.match(/^export .*/gm)
  expect(exported).toHaveLength(2)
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
  ])('refuses a session that is %s', async (_, over, error) => {
    walkIs(over)
    await startFailsWith(error)
  })

  it('says so when a read or the write fails', async () => {
    vi.mocked(readSessionWalk).mockRejectedValueOnce(new Error('down'))
    await startFailsWith('Failed to start the chat')
    mockBatch.mockRejectedValueOnce(new Error('down'))
    expect(await startSessionWalk(EVENT)).toEqual({ error: 'Failed to start the chat' })
  })
})

describe('saveWalkCheckIn', () => {
  const RESULTS = [
    { itemId: 'jog', status: 'done', actual: { kind: 'duration', minutes: 20 } },
  ] as const
  const CARD = {
    eventId: EVENT,
    startAt: START,
    planVersion: 'v1',
    routeId: 'main',
    results: RESULTS,
  }
  const refusesWith = async (error: unknown, input: unknown = CARD): Promise<void> => {
    expect(await saveWalkCheckIn(input)).toEqual({ error })
    expect(saveCheckIn).not.toHaveBeenCalled()
  }

  it('saves through the session page’s own check-in action', async () => {
    expect(await saveWalkCheckIn(CARD)).toEqual({ data: { savedAt: START } })
    expect(readSessionWalk).toHaveBeenCalledWith(USER, EVENT)
    expect(saveCheckIn).toHaveBeenCalledWith({
      eventId: EVENT,
      routeId: 'main',
      results: RESULTS,
    })
  })

  it('passes that action’s refusal on', async () => {
    vi.mocked(saveCheckIn).mockResolvedValue({ error: 'Too many requests' })
    expect(await saveWalkCheckIn(CARD)).toEqual({ error: 'Too many requests' })
  })

  it('refuses a signed-out caller', async () => {
    vi.mocked(auth).mockResolvedValue(null as never)
    await refusesWith('Unauthorized')
    expect(readSessionWalk).not.toHaveBeenCalled()
  })

  it.each([
    ['another field', { ...CARD, userId: 'user-2' }],
    ['no plan version', { ...CARD, planVersion: undefined }],
    ['a start that is no instant', { ...CARD, startAt: 'today' }],
    ['no input', null],
  ])('refuses %s', async (_, input) => {
    await refusesWith('This card is not valid. Ask Cy to check it in again.', input)
    expect(readSessionWalk).not.toHaveBeenCalled()
  })

  it.each([
    ['deleted, or not theirs', null, WALK_REFUSALS.gone],
    ['checked in since', { checkedIn: true }, WALK_REFUSALS.checkedIn],
    ['off the calendar’s times', { startAt: null }, WALK_REFUSALS.untimed],
    ['without its plan', { plan: null }, WALK_REFUSALS.noPlan],
    [
      'moved',
      { startAt: new Date('2026-12-27T09:00:00.000Z') },
      'This session has moved since Cy made this card. Ask Cy to check it in again.',
    ],
    [
      'on an edited plan',
      { planVersion: 'v2' },
      'The plan has changed since Cy made this card. Ask Cy to check it in again.',
    ],
  ])('saves nothing for a session that is %s', async (_, over, error) => {
    walkIs(over)
    await refusesWith(error)
  })

  it('says so when the session cannot be read', async () => {
    vi.mocked(readSessionWalk).mockRejectedValue(new Error('down'))
    await refusesWith('Failed to save check-in')
  })
})
