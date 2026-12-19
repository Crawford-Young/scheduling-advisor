import { z } from 'zod'

// cybond-specs#48: the 409 the chat route sends while the user already has a
// turn in flight. The turn lock is per user, so the body says whether that
// turn is in the conversation that asked: only then can a reload of this page
// show the reply. Shared by the route and the chat panel; client-safe.

/** The status the route answers a turn in flight with, and the client reads. */
export const HTTP_CONFLICT = 409

/** The 409 body's `error` when the caller already has a turn in flight. */
export const TURN_IN_FLIGHT_ERROR = 'turn_in_flight'

export interface TurnInFlightBody {
  readonly error: typeof TURN_IN_FLIGHT_ERROR
  /** Absent when the conversation holding the turn could not be read. */
  readonly here?: boolean
  /** True when the turn is no longer in flight: its reply landed here. */
  readonly answered?: boolean
  /** True when the message was already stored here, answered or not (#878). */
  readonly stored?: boolean
}

/** Where the turn in flight is, as the client reads it from a 409. */
export type TurnInFlightPlace = 'answered' | 'stored' | 'here' | 'elsewhere' | 'unknown'

/** The 409 body for a turn in flight in `inFlight` (null: unread), asked from `conversationId`. */
export function turnInFlightBody(
  inFlight: string | null,
  conversationId: string,
): TurnInFlightBody {
  if (inFlight === null) return { error: TURN_IN_FLIGHT_ERROR }
  return { error: TURN_IN_FLIGHT_ERROR, here: inFlight === conversationId }
}

/**
 * The 409 body for a Retry whose reply already landed in this conversation
 * (#48 review): a reload of the page shows it. It says `here` too, so a tab on
 * an older bundle, which reads no `answered`, still offers that reload.
 */
export const REPLY_ANSWERED_BODY: TurnInFlightBody = {
  error: TURN_IN_FLIGHT_ERROR,
  here: true,
  answered: true,
}

/**
 * The 409 body for a message already stored in this conversation (#878): a
 * resend, a stale tab's Retry, or the second of two POSTs at once. Its turn
 * may be answered, running or unanswered, so it claims no reply; a reload
 * shows where it stands. `here` again lets an older bundle offer that reload.
 */
export const MESSAGE_STORED_BODY: TurnInFlightBody = {
  error: TURN_IN_FLIGHT_ERROR,
  here: true,
  stored: true,
}

const bodySchema = z.object({
  error: z.literal(TURN_IN_FLIGHT_ERROR),
  here: z.boolean(),
  answered: z.boolean().optional(),
  stored: z.boolean().optional(),
})

/** Where a 409's body says the turn is; anything else it could hold is `unknown`. */
export function turnInFlightPlace(responseBody: string | undefined): TurnInFlightPlace {
  let json: unknown
  try {
    json = JSON.parse(responseBody ?? '')
  } catch {
    return 'unknown'
  }
  const parsed = bodySchema.safeParse(json)
  if (!parsed.success) return 'unknown'
  if (parsed.data.answered === true) return 'answered'
  if (parsed.data.stored === true) return 'stored'
  return parsed.data.here ? 'here' : 'elsewhere'
}
