import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockLimit = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn(() => ({ limit: mockLimit })))

vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: () => ({ from: () => ({ leftJoin: () => ({ where: mockWhere }) }) }) },
}))

import { readSessionWalk, sessionLinkOf } from './session-walk'

const OWNER = 'user-1'
const EVENT_ID = '11111111-1111-4111-8111-111111111111'
const START = new Date('2026-12-26T18:00:00Z')

const blockWith = (minutes: number): unknown => [
  {
    kind: 'exercise',
    id: 'plan',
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

describe('sessionLinkOf', () => {
  it("reads the conversation's session marker, and only that role", () => {
    const { sql, params } = rendered(sessionLinkOf('conv-1'))
    expect(sql).toContain('conversation_id = $1')
    expect(sql).toContain('role = $2')
    expect(params).toEqual(['conv-1', 'session'])
  })
})
