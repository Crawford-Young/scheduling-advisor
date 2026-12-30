/** The check-ins of one account as they are kept on the phone: one text, written whole. */
import { z } from 'zod'

import { checkInSchema, errorSchema, type ErrorCode, type SaveCheckInRequest } from '@/api/contract'

/** Raise when the stored shape changes, and read the older one here. */
const VERSION = 1

/** A check-in that has not reached the server, as far as this phone knows. */
export interface WaitingCheckIn {
  readonly eventId: string
  readonly checkIn: SaveCheckInRequest
  /** Answers to it that could not be read, and when the first came, in epoch ms. */
  readonly unreadableAnswers?: { readonly count: number; readonly since: number } | undefined
  /** Such answers have come for a day or more. It is still sent, but the person may be told. */
  readonly stuck?: true | undefined
}

/**
 * A check-in the server refused for good, or a session one it answered with `kept_newer`: it holds
 * another check-in and did not keep this one. It holds what the person entered.
 */
export interface RefusedCheckIn extends Pick<WaitingCheckIn, 'eventId' | 'checkIn'> {
  readonly code?: ErrorCode | 'kept_newer' | undefined
}

export interface StoredList {
  /** Oldest first. */
  readonly waiting: readonly WaitingCheckIn[]
  readonly refused: readonly RefusedCheckIn[]
  /**
   * What could not be read, never sent. Each is the text of a list: the whole one that was found,
   * or one holding just the entry. Every start reads them again, so a later version of the app,
   * which can read more, takes their entries back.
   */
  readonly unreadable: readonly string[]
}

const [dayAnswer, sessionAnswer] = checkInSchema.options

/** The request is the answer's shape, less what the server works out. */
export const requestSchema = z.discriminatedUnion('kind', [
  dayAnswer.partial({ note: true }),
  sessionAnswer.omit({ answer: true }),
])

const entrySchema = z.object({ eventId: z.string(), checkIn: requestSchema })
const waitingSchema = entrySchema.extend({
  unreadableAnswers: z.object({ count: z.number(), since: z.number() }).optional(),
  stuck: z.literal(true).optional(),
})
const refusedSchema = entrySchema.extend({
  code: errorSchema.shape.error.shape.code.or(z.literal('kept_newer')).optional(),
})

const listSchema = z.object({
  version: z.literal(VERSION),
  waiting: z.array(z.unknown()),
  refused: z.array(z.unknown()),
  unreadable: z.array(z.string()),
})

function parseList(text: string): z.output<typeof listSchema> | undefined {
  try {
    return listSchema.safeParse(JSON.parse(text)).data
  } catch {
    return undefined
  }
}

const EMPTY = { waiting: [], refused: [], unreadable: [] }

const listText = (list: Record<keyof StoredList, readonly unknown[]>): string =>
  JSON.stringify({ version: VERSION, ...list })

/** Never throws, and drops nothing: what it can't read is in `unreadable`. */
export function readStoredList(text: string | null): StoredList {
  if (text === null) return EMPTY
  const stored = parseList(text)
  if (stored === undefined) return { ...EMPTY, unreadable: [text] }

  // Set aside by an earlier start, so older than the rest.
  const earlier = stored.unreadable.map(readStoredList)
  const unreadable = earlier.flatMap((list) => list.unreadable)
  function readAll<T>(
    name: 'waiting' | 'refused',
    schema: z.ZodType<T>,
    entries: readonly unknown[],
  ): T[] {
    return entries.flatMap((entry) => {
      const read = schema.safeParse(entry)
      if (read.success) return [read.data]
      unreadable.push(listText({ ...EMPTY, [name]: [entry] }))
      return []
    })
  }
  const waiting = [
    ...earlier.flatMap((list) => list.waiting),
    ...readAll('waiting', waitingSchema, stored.waiting),
  ]
  const refused = [
    ...earlier.flatMap((list) => list.refused),
    ...readAll('refused', refusedSchema, stored.refused),
  ]
  return { waiting, refused, unreadable }
}

export function storedListText({ waiting, refused, unreadable }: StoredList): string {
  return listText({ waiting, refused, unreadable })
}
