import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockLimit = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn(() => ({ limit: mockLimit })))

vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
const mockChatWhere = vi.hoisted(() =>
  vi.fn(() => ({
    orderBy: (...order: unknown[]) => ({ limit: () => mockFound(order) }),
    limit: () => mockLinked(),
  })),
)
const mockFound = vi.hoisted(() => vi.fn())
const mockLinked = vi.hoisted(() => vi.fn())
vi.mock('@/db', () => ({
  db: {
    select: () => ({
      from: () => ({ leftJoin: () => ({ where: mockWhere }), where: mockChatWhere }),
    }),
  },
}))

import { findWalkChat, readSessionWalk, readWalkOfChat, sessionLinkOf } from './session-walk'

const OWNER = 'user-1'
const EVENT_ID = '11111111-1111-4111-8111-111111111111'
const START = new Date('2026-12-26T18:00:00Z')

const blockWith = (minutes: number, over: object = {}): unknown => [
  {
    kind: 'exercise',
    id: 'plan',
    ...over,
    plan: {
      routes: [
        {
          id: 'home',
          name: 'Home',
          items: [{ id: 'jog', name: 'Jog', dose: { kind: 'duration', minutes }, cues: [] }],
        },
      ],
    },
  },
]

const row = (over: object = {}): object => ({
  title: 'Strength',
  startAt: START,
  endAt: null,
  allDay: false,
  details: blockWith(20),
  seriesId: null,
  checkInId: null,
  ...over,
})

const rendered = (value: unknown): { sql: string; params: unknown[] } =>
  new PgDialect().sqlToQuery(value as SQL)

describe('readSessionWalk', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLimit.mockResolvedValue([row()])
  })

  it("reads the caller's own session, its plan and whether it is checked in", async () => {
    const walk = await readSessionWalk(OWNER, EVENT_ID)
    expect(walk).toMatchObject({
      eventId: EVENT_ID,
      title: 'Strength',
      startAt: START,
      endAt: null,
      allDay: false,
      checkedIn: false,
    })
    expect(walk?.plan?.routes[0]?.items[0]?.name).toBe('Jog')
    const where = rendered((mockWhere.mock.calls as unknown as unknown[][])[0]?.[0])
    expect(where.sql).toBe('("events"."id" = $1 and "events"."user_id" = $2)')
    expect(where.params).toEqual([EVENT_ID, OWNER])
  })

  it('counts any check-in on the session, the day check-in included', async () => {
    mockLimit.mockResolvedValue([row({ checkInId: 'c1' })])
    expect((await readSessionWalk(OWNER, EVENT_ID))?.checkedIn).toBe(true)
  })

  it.each([
    ['a one-off', {}, true],
    ["a session on its series' plan", { seriesId: 's1' }, false],
    [
      'a session of a series with a plan of its own',
      { seriesId: 's1', details: blockWith(20, { ownPlan: true }) },
      true,
    ],
    ['a session of a series with no plan', { seriesId: 's1', details: null }, false],
  ])('says whether the plan is its own: %s', async (_, over, ownPlan) => {
    mockLimit.mockResolvedValue([row(over)])
    expect((await readSessionWalk(OWNER, EVENT_ID))?.ownPlan).toBe(ownPlan)
  })

  it.each([
    ['a one-off', null, false],
    ['a session of a series', 's1', true],
  ])('says whether it is of a series: %s', async (_, seriesId, inSeries) => {
    mockLimit.mockResolvedValue([row({ seriesId })])
    expect((await readSessionWalk(OWNER, EVENT_ID))?.inSeries).toBe(inSeries)
  })

  it('has no plan when the event holds no exercise block', async () => {
    mockLimit.mockResolvedValue([row({ details: null })])
    expect((await readSessionWalk(OWNER, EVENT_ID))?.plan).toBeNull()
  })

  it('is null for an event that is gone or is not theirs', async () => {
    mockLimit.mockResolvedValue([])
    expect(await readSessionWalk(OWNER, EVENT_ID)).toBeNull()
  })

  it('is null for a malformed id, without a read', async () => {
    expect(await readSessionWalk(OWNER, 'not-an-id')).toBeNull()
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('gives an edited plan another version, and the same plan the same one', async () => {
    const first = await readSessionWalk(OWNER, EVENT_ID)
    const same = await readSessionWalk(OWNER, EVENT_ID)
    mockLimit.mockResolvedValue([row({ details: blockWith(25) })])
    const edited = await readSessionWalk(OWNER, EVENT_ID)
    expect(same?.planVersion).toBe(first?.planVersion)
    expect(edited?.planVersion).not.toBe(first?.planVersion)
  })
})

describe('findWalkChat', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFound.mockResolvedValue([{ id: 'conv-1', used: true }])
  })

  it("finds the caller's own live walk for this event, one they wrote in first", async () => {
    expect(await findWalkChat(OWNER, EVENT_ID)).toEqual({ id: 'conv-1', used: true })
    const where = rendered((mockChatWhere.mock.calls as unknown as unknown[][])[0]?.[0])
    expect(where.sql).toBe(
      '("conversations"."user_id" = $1 and "conversations"."deleted_at" is null and "conversations"."expires_at" > $2 and ' +
        "(select link.content #>> '{}' from messages link where link.conversation_id = conversations.id and link.role = $3 order by link.created_at limit 1) = $4)",
    )
    expect(where.params).toEqual([OWNER, expect.any(String), 'session', EVENT_ID])
    const order = (mockFound.mock.calls[0] as [unknown[]])[0].map((part) => rendered(part).sql)
    expect(order).toEqual([
      'exists (select 1 from messages turn where turn.conversation_id = conversations.id and turn.role <> $1) desc',
      '"conversations"."updated_at" desc',
    ])
  })

  it('is null when there is none', async () => {
    mockFound.mockResolvedValue([])
    expect(await findWalkChat(OWNER, EVENT_ID)).toBeNull()
  })
})

describe('readWalkOfChat', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLinked.mockResolvedValue([{ eventId: EVENT_ID }])
    mockLimit.mockResolvedValue([row({ checkInId: 'c1' })])
  })

  it("names the session of the caller's own chat and whether it is checked in", async () => {
    expect(await readWalkOfChat(OWNER, 'conv-1')).toEqual({ eventId: EVENT_ID, checkedIn: true })
    const where = rendered((mockChatWhere.mock.calls as unknown as unknown[][])[0]?.[0])
    expect(where.sql).toBe('("conversations"."id" = $1 and "conversations"."user_id" = $2)')
    expect(where.params).toEqual(['conv-1', OWNER])
    const session = rendered((mockWhere.mock.calls as unknown as unknown[][])[0]?.[0])
    expect(session.params).toEqual([EVENT_ID, OWNER])
  })

  it('is null for a chat opened for no session, and for none of theirs', async () => {
    mockLinked.mockResolvedValue([{ eventId: null }])
    expect(await readWalkOfChat(OWNER, 'conv-1')).toBeNull()
    mockLinked.mockResolvedValue([])
    expect(await readWalkOfChat(OWNER, 'conv-1')).toBeNull()
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('is null once the session is gone', async () => {
    mockLimit.mockResolvedValue([])
    expect(await readWalkOfChat(OWNER, 'conv-1')).toBeNull()
  })
})

describe('sessionLinkOf', () => {
  it("reads the conversation's session marker, and only that role", () => {
    const { sql, params } = rendered(sessionLinkOf('conv-1'))
    expect(sql).toContain('conversation_id = $1')
    expect(sql).toContain('role = $2')
    expect(params).toEqual(['conv-1', 'session'])
  })
})
