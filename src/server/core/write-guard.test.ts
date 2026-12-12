// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// getWriteTargetFor: what an MCP write tool reads before it changes or deletes
// an event. The database is a queue of answers, one per query, and the
// drizzle operators are replaced by plain records so each case can read the
// conditions a query was given.

const { answers, wheres } = vi.hoisted(() => ({
  answers: [] as unknown[],
  wheres: [] as unknown[],
}))

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  and: (...parts: unknown[]) => parts,
  eq: (column: { name: string }, value: unknown) => `${column.name} = ${String(value)}`,
  gt: (column: { name: string }, value: unknown) =>
    `${column.name} > ${value instanceof Date ? 'now' : String(value)}`,
}))
vi.mock('@/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          wheres.push(condition)
          return {
            limit: async () => {
              const next = answers.shift()
              if (next instanceof Error) throw next
              return next
            },
          }
        },
      }),
    }),
  },
}))

import { DrizzleQueryError } from 'drizzle-orm/errors'
import { logger } from '@/lib/logger'
import { NOT_FOUND, READ_FAILED } from '@/server/core/reads'
import { getWriteTargetFor } from '@/server/core/write-guard'

const USER = 'user-a'
const EVENT = '11111111-1111-4111-8111-111111111111'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const OWN_EVENT = [`id = ${EVENT}`, `user_id = ${USER}`]
const OWN_SERIES = [`id = ${SERIES}`, `user_id = ${USER}`]
// Any fixed occurrence counts, whatever its status or time: a check-in can
// complete a fixed upcoming one, and that must not switch the rule off.
const ANY_FIXED_OCCURRENCE = [`user_id = ${USER}`, `series_id = ${SERIES}`, 'fixed = true']

beforeEach(() => {
  vi.clearAllMocks()
  answers.length = 0
  wheres.length = 0
})

describe('getWriteTargetFor', () => {
  it.each([
    ['a missing id', {}],
    ['an id that is not a guid', { id: 'nope', scope: 'this' }],
    ['an unknown scope', { id: EVENT, scope: 'all' }],
    ['a userId key', { id: EVENT, scope: 'this', userId: 'user-b' }],
  ])('refuses %s before any query', async (_label, input) => {
    const result = await getWriteTargetFor(USER, input)
    expect(result).toEqual({ error: expect.objectContaining({ fieldErrors: expect.anything() }) })
    expect(wheres).toEqual([])
  })

  it('answers Not found for an id the caller does not own, and reads by id and owner', async () => {
    answers.push([])
    expect(await getWriteTargetFor(USER, { id: EVENT, scope: 'series' })).toEqual({
      error: NOT_FOUND,
    })
    expect(wheres).toEqual([OWN_EVENT])
  })

  it.each([
    [false, null],
    [true, null],
    [false, SERIES],
    [true, SERIES],
  ])('reads one event alone: fixed %s, series %s', async (fixed, seriesId) => {
    answers.push([{ fixed, seriesId }])
    expect(await getWriteTargetFor(USER, { id: EVENT, scope: 'this' })).toEqual({
      data: { seriesId, fixed },
    })
    expect(wheres).toEqual([OWN_EVENT])
  })

  it('asks nothing more when the named event is fixed or in no series', async () => {
    answers.push([{ fixed: true, seriesId: SERIES }])
    expect(await getWriteTargetFor(USER, { id: EVENT, scope: 'series' })).toEqual({
      data: { seriesId: SERIES, fixed: true },
    })
    answers.push([{ fixed: false, seriesId: null }])
    expect(await getWriteTargetFor(USER, { id: EVENT, scope: 'series' })).toEqual({
      data: { seriesId: null, fixed: false },
    })
    expect(wheres).toEqual([OWN_EVENT, OWN_EVENT])
  })

  it('calls a series fixed when its own row is', async () => {
    answers.push([{ fixed: false, seriesId: SERIES }], [{ fixed: true }])
    expect(await getWriteTargetFor(USER, { id: EVENT, scope: 'series' })).toEqual({
      data: { seriesId: SERIES, fixed: true },
    })
    expect(wheres).toEqual([OWN_EVENT, OWN_SERIES])
  })

  it('calls a series fixed when any occurrence is, whatever its status or time', async () => {
    answers.push([{ fixed: false, seriesId: SERIES }], [{ fixed: false }], [{ id: 'other' }])
    expect(await getWriteTargetFor(USER, { id: EVENT, scope: 'series' })).toEqual({
      data: { seriesId: SERIES, fixed: true },
    })
    // No status and no start time in the condition: a completed or past fixed row is found.
    expect(wheres).toEqual([OWN_EVENT, OWN_SERIES, ANY_FIXED_OCCURRENCE])
  })

  it('answers not fixed when the series and every occurrence are free', async () => {
    answers.push([{ fixed: false, seriesId: SERIES }], [{ fixed: false }], [])
    expect(await getWriteTargetFor(USER, { id: EVENT, scope: 'series' })).toEqual({
      data: { seriesId: SERIES, fixed: false },
    })
  })

  it('answers Not found when the series row is not the caller’s', async () => {
    answers.push([{ fixed: false, seriesId: SERIES }], [])
    expect(await getWriteTargetFor(USER, { id: EVENT, scope: 'series' })).toEqual({
      error: NOT_FOUND,
    })
  })

  it.each([
    [new TypeError('select "title" SECRET'), 'TypeError'],
    [new DrizzleQueryError('select 1', [], new RangeError('driver failure')), 'RangeError'],
    ['SECRET', 'unknown'],
  ])('answers the fixed failure and logs only the class of %s', async (thrown, errorName) => {
    answers.push(thrown instanceof Error ? thrown : Promise.reject(thrown))
    expect(await getWriteTargetFor(USER, { id: EVENT, scope: 'this' })).toEqual({
      error: READ_FAILED,
    })
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      [{ userId: USER, read: 'getWriteTargetFor', errorName }, 'A read failed'],
    ])
  })
})
