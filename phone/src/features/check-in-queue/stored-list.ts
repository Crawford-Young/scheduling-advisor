/** The check-ins of one account as they are kept on the phone: one text, written whole. */
import { z } from 'zod'

import { checkInSchema, errorSchema, type ErrorCode, type SaveCheckInRequest } from '@/api/contract'

/** Raise when the stored shape changes, and read the older one here. */
const VERSION = 1

/** A check-in that has not reached the server, as far as this phone knows. */
export interface WaitingCheckIn {
  readonly eventId: string
  readonly checkIn: SaveCheckInRequest
}

/** A check-in the server refused for good. It holds what the person entered. */
export interface RefusedCheckIn extends WaitingCheckIn {
  readonly code?: ErrorCode | undefined
}

export interface StoredList {
  /** Oldest first. */
  readonly waiting: readonly WaitingCheckIn[]
  readonly refused: readonly RefusedCheckIn[]
  /** What could not be read, as it was found: kept, and never sent. */
  readonly unreadable: readonly unknown[]
}

const [dayAnswer, sessionAnswer] = checkInSchema.options

/** The request is the answer's shape, less what the server works out. */
export const requestSchema = z.discriminatedUnion('kind', [
  dayAnswer.partial({ note: true }),
  sessionAnswer.omit({ answer: true }),
])

const waitingSchema = z.object({ eventId: z.string(), checkIn: requestSchema })
const refusedSchema = waitingSchema.extend({ code: errorSchema.shape.error.shape.code.optional() })

const listSchema = z.object({
  version: z.literal(VERSION),
  waiting: z.array(z.unknown()),
  refused: z.array(z.unknown()),
  unreadable: z.array(z.unknown()),
})

function parseList(text: string): z.output<typeof listSchema> | undefined {
  try {
    return listSchema.safeParse(JSON.parse(text)).data
  } catch {
    return undefined
  }
}

/** Never throws, and drops nothing: what it can't read is in `unreadable`. */
export function readStoredList(text: string | null): StoredList {
  if (text === null) return { waiting: [], refused: [], unreadable: [] }
  const stored = parseList(text)
  if (stored === undefined) return { waiting: [], refused: [], unreadable: [text] }

  const unreadable = [...stored.unreadable]
  function readAll<T>(entries: readonly unknown[], schema: z.ZodType<T>): T[] {
    return entries.flatMap((entry) => {
      const read = schema.safeParse(entry)
      if (read.success) return [read.data]
      unreadable.push(entry)
      return []
    })
  }
  const waiting = readAll(stored.waiting, waitingSchema)
  const refused = readAll(stored.refused, refusedSchema)
  return { waiting, refused, unreadable }
}

export function storedListText({ waiting, refused, unreadable }: StoredList): string {
  return JSON.stringify({ version: VERSION, waiting, refused, unreadable })
}
