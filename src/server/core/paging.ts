import { z } from 'zod'
import { answerFits } from '@/lib/mcp/answer-budget'

// Paging for the MCP list reads (#304, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable.
//
// A cursor is base64url JSON `{ k, p }`: `k` names the list it was made for
// and `p` is the position after the last item answered. It is not signed: it
// names a position and nothing else, every query still binds the caller's
// own `user_id`, so a forged or borrowed cursor can only move within the
// caller's own rows. Any cursor that does not decode to exactly that shape
// is refused with one fixed message that never echoes it.

export const MIN_PAGE_LIMIT = 1
export const MAX_PAGE_LIMIT = 500
export const DEFAULT_PAGE_LIMIT = 100
/** The longest cursor read. Each list's own fits well inside it. */
export const MAX_CURSOR_LENGTH = 256
export const INVALID_CURSOR = 'Invalid cursor: pass back a nextCursor from the same tool, unchanged'

/** A list read's `limit`: the most items one answer holds. */
export const pageLimitSchema = z
  .int()
  .min(MIN_PAGE_LIMIT)
  .max(MAX_PAGE_LIMIT)
  .default(DEFAULT_PAGE_LIMIT)

const BASE64URL = /^[A-Za-z0-9_-]+$/

/** Thrown when not even one item of a page fits the answer byte budget. */
export class AnswerTooLargeError extends Error {
  override readonly name = 'AnswerTooLargeError'
}

/** The cursor for `position` in the list named `kind`. */
export function encodeCursor(kind: string, position: Readonly<Record<string, unknown>>): string {
  return Buffer.from(JSON.stringify({ k: kind, p: position }), 'utf8').toString('base64url')
}

function decoded(cursor: string): unknown {
  if (!BASE64URL.test(cursor)) return undefined
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * A cursor for the list named `kind`, read as its position: the length is
 * checked first, then the decoded JSON must be exactly `{ k: kind, p }` with
 * `p` matching `shape` and holding no other key.
 */
export function cursorSchema<Shape extends z.ZodRawShape>(
  kind: string,
  shape: Shape,
): z.ZodType<z.output<z.ZodObject<Shape, z.core.$strict>>, string> {
  const envelope = z.strictObject({ k: z.literal(kind), p: z.strictObject(shape) })
  return z
    .string()
    .max(MAX_CURSOR_LENGTH, { abort: true })
    .transform((cursor, context) => {
      const parsed = envelope.safeParse(decoded(cursor))
      if (parsed.success) return parsed.data.p
      context.issues.push({ code: 'custom', message: INVALID_CURSOR, input: cursor })
      return z.NEVER
    })
}

/**
 * One page of a list as its answer. `items` are the page asked for and `more`
 * says whether the list goes on past them. When the answer built from all of
 * them passes the byte budget, items are cut from the end until it fits, and
 * the cursor then names the position after the last item kept. A page whose
 * first item alone does not fit throws `AnswerTooLargeError`: skipping the
 * item would hide it, and answering it would break the budget.
 * `cursorAfter(last, count)` is handed the last item kept and how many were.
 */
export function fitPage<Item, Data>(
  items: readonly Item[],
  more: boolean,
  cursorAfter: (last: Item, count: number) => string,
  build: (page: readonly Item[], nextCursor: string | null) => Data,
): Data {
  const cutAt = (count: number): Data =>
    build(items.slice(0, count), cursorAfter(items[count - 1]!, count))
  const whole = more ? cutAt(items.length) : build(items, null)
  if (answerFits(whole)) return whole
  // The most items that fit, found by halving: each try serializes the answer once.
  let fitted: Data | undefined
  let low = 1
  let high = items.length - 1
  while (low <= high) {
    const count = Math.floor((low + high) / 2)
    const candidate = cutAt(count)
    if (answerFits(candidate)) {
      fitted = candidate
      low = count + 1
    } else {
      high = count - 1
    }
  }
  if (fitted === undefined) throw new AnswerTooLargeError()
  return fitted
}
