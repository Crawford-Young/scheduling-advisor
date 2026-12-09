import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ANSWER_BYTE_BUDGET, answerFits } from '@/lib/mcp/answer-budget'
import {
  AnswerTooLargeError,
  DEFAULT_PAGE_LIMIT,
  INVALID_CURSOR,
  MAX_CURSOR_LENGTH,
  MAX_PAGE_LIMIT,
  MIN_PAGE_LIMIT,
  cursorSchema,
  encodeCursor,
  fitPage,
  pageLimitSchema,
} from '@/server/core/paging'

// Paging for the MCP list reads (#304, docs/agents/mcp-core.md): the limit,
// the cursor (a position and nothing else) and the byte-budget cut.

const ID = '11111111-1111-4111-8111-111111111111'
const AT = '2026-12-07T15:00:00.000Z'
const position = cursorSchema('schedule', { startAt: z.iso.datetime(), id: z.guid() })

function base64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url')
}

function messagesOf(result: z.ZodSafeParseResult<unknown>): string[] {
  return result.success ? [] : result.error.issues.map((issue) => issue.message)
}

describe('the page limit', () => {
  it('is 100 when not given and takes 1 to 500', () => {
    expect([MIN_PAGE_LIMIT, DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT]).toEqual([1, 100, 500])
    expect(pageLimitSchema.parse(undefined)).toBe(DEFAULT_PAGE_LIMIT)
    expect(pageLimitSchema.parse(1)).toBe(1)
    expect(pageLimitSchema.parse(500)).toBe(500)
  })

  it('refuses 0, 501, a fraction and a numeric string', () => {
    for (const limit of [0, 501, 1.5, '5', -1]) {
      expect(pageLimitSchema.safeParse(limit).success, String(limit)).toBe(false)
    }
  })
})

describe('the cursor', () => {
  it('round-trips a position, and only the position', () => {
    const cursor = encodeCursor('schedule', { startAt: AT, id: ID })
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(cursor.length).toBeLessThanOrEqual(MAX_CURSOR_LENGTH)
    expect(position.parse(cursor)).toEqual({ startAt: AT, id: ID })
  })

  it('refuses a cursor made for another list', () => {
    const cursor = encodeCursor('search', { startAt: AT, id: ID })
    expect(messagesOf(position.safeParse(cursor))).toEqual([INVALID_CURSOR])
  })

  it('refuses garbage, forged shapes and wrong types with one fixed message', () => {
    const forged = [
      '',
      'not a cursor!',
      '%%%',
      base64url('not json'),
      base64url('[]'),
      base64url('null'),
      base64url('{"k":"schedule"}'),
      base64url(JSON.stringify({ k: 'schedule', p: { startAt: AT } })),
      base64url(JSON.stringify({ k: 'schedule', p: { startAt: AT, id: 'x' } })),
      base64url(JSON.stringify({ k: 'schedule', p: { startAt: 'yesterday', id: ID } })),
      base64url(JSON.stringify({ k: 'schedule', p: { startAt: AT, id: ID, userId: ID } })),
      base64url(JSON.stringify({ k: 'schedule', p: { startAt: AT, id: ID }, userId: ID })),
      `${encodeCursor('schedule', { startAt: AT, id: ID })}.`,
    ]
    for (const cursor of forged) {
      expect(messagesOf(position.safeParse(cursor)), cursor).toEqual([INVALID_CURSOR])
    }
  })

  it('never echoes the cursor it refuses', () => {
    const secret = base64url(JSON.stringify({ k: 'schedule', p: { secret: 'SECRET' } }))
    const result = position.safeParse(secret)
    expect(JSON.stringify(result.error)).not.toContain(secret)
    expect(INVALID_CURSOR).not.toContain('SECRET')
  })

  it('refuses an overlong cursor before decoding it, and a value that is not a string', () => {
    const long = 'A'.repeat(MAX_CURSOR_LENGTH + 1)
    const result = position.safeParse(long)
    expect(result.success).toBe(false)
    expect(result.error!.issues).toHaveLength(1)
    expect(result.error!.issues[0]!.code).toBe('too_big')
    expect(position.safeParse(42).success).toBe(false)
    expect(position.safeParse({ startAt: AT, id: ID }).success).toBe(false)
  })
})

interface Item {
  readonly id: number
  readonly text: string
}

function items(count: number, size: number): Item[] {
  return Array.from({ length: count }, (_, id) => ({ id, text: 'x'.repeat(size) }))
}

function build(page: readonly Item[], nextCursor: string | null): Record<string, unknown> {
  return { items: page, nextCursor }
}

const after = (last: Item, count: number): string => `after-${last.id}-${count}`

describe('fitPage', () => {
  it('answers the whole page, with no cursor when nothing is left', () => {
    expect(fitPage(items(3, 1), false, after, build)).toEqual({
      items: items(3, 1),
      nextCursor: null,
    })
    expect(fitPage([], false, after, build)).toEqual({ items: [], nextCursor: null })
  })

  it('names the position after the last item when more are left', () => {
    expect(fitPage(items(3, 1), true, after, build)).toEqual({
      items: items(3, 1),
      nextCursor: 'after-2-3',
    })
  })

  it('cuts from the end at the byte budget and resumes after the last item kept', () => {
    // Ten items of a tenth of the budget each: about nine fit with the wrapper.
    const page = items(10, ANSWER_BYTE_BUDGET / 10)
    const fitted = fitPage(page, false, after, build) as { items: Item[]; nextCursor: string }
    const kept = fitted.items.length
    expect(kept).toBeGreaterThan(0)
    expect(kept).toBeLessThan(page.length)
    expect(fitted.items).toEqual(page.slice(0, kept))
    expect(fitted.nextCursor).toBe(`after-${kept - 1}-${kept}`)
    expect(answerFits(fitted)).toBe(true)
    // The most that fit: one more item would not.
    expect(answerFits(build(page.slice(0, kept + 1), `after-${kept}-${kept + 1}`))).toBe(false)
  })

  it('throws when not even one item fits', () => {
    expect(() => fitPage(items(2, ANSWER_BYTE_BUDGET), true, after, build)).toThrow(
      AnswerTooLargeError,
    )
    expect(() => fitPage(items(1, ANSWER_BYTE_BUDGET), false, after, build)).toThrow(
      AnswerTooLargeError,
    )
    expect(new AnswerTooLargeError().name).toBe('AnswerTooLargeError')
  })
})
