import { buildSessionContext } from '@/lib/chat/session-context'
import { buildSessionTools } from '@/lib/chat/session-tools'
import { isConfirmSignal } from '@/lib/chat/card-signal'
import { confirmedSummaries } from '@/lib/chat/change-proposal'
import { getGearSummary } from '@/lib/chat/gear-summary'
import { extractText } from '@/lib/chat/message-content'
import { getMode } from '@/lib/chat/modes'
import { toolNamesFor } from '@/lib/chat/modes/advisor-core'
import { SESSION_MODE } from '@/lib/chat/modes/session'
import {
  boundHistory,
  buildChatInstructions,
  buildChatMessages,
  toModelTurns,
} from '@/lib/chat/request-parts'
import { retrySince } from '@/lib/chat/retry-since'
import { buildChatTools, pickTools, retryNote } from '@/lib/chat/tools'
import { createTurnRefs } from '@/lib/chat/turn-refs'
import { safeLogError } from '@/server/chat-settle'
import { readReplayHistory } from '@/server/queries/chat-turns'
import { readSessionWalk } from '@/server/session-walk'

// What a chat turn reads before its model call (src/server/chat-turn.ts). A
// plain module, never 'use server': every read is bound to the id the turn's
// caller authenticated, and none asks for a session.

/** How long a turn waits for the gear read, from the read's start. */
const GEAR_READ_LIMIT_MS = 2_000

// What the model call is built from, read after the user turn is stored.
export interface TurnInputs {
  readonly messages: ReturnType<typeof buildChatMessages>
  readonly instructions: ReturnType<typeof buildChatInstructions>
  readonly tools: ReturnType<typeof pickTools>
}

/** The stored turn its inputs are read for. */
export interface StoredTurn {
  readonly userId: string
  readonly conversationId: string
  /** The event a walk-through is about; null for every other chat. */
  readonly sessionEventId: string | null
  /** The words of the user turn just stored. */
  readonly message: string
  readonly retrying: boolean
  readonly requestStartedAt: number
  readonly readTimeZone: () => Promise<string>
}

/**
 * The person's gear for one turn. A read that fails, or is not back within the
 * limit, costs the turn its gear tool, never its answer: null, as with no gear.
 */
async function readGear(userId: string, conversationId: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new DOMException('The gear read took too long', 'TimeoutError')),
      GEAR_READ_LIMIT_MS,
    )
  })
  try {
    return await Promise.race([getGearSummary(userId), limit])
  } catch (err) {
    safeLogError('Chat gear read failed', err, { conversationId })
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Everything the model call of `turn` is built from. */
export function readTurnInputs({
  userId,
  conversationId,
  sessionEventId,
  message,
  retrying,
  requestStartedAt,
  readTimeZone,
}: StoredTurn): Promise<TurnInputs> {
  const advisor = getMode('advisor')
  // cybond-specs#5: the session is read again for every turn, as the caller's
  // own, so an edited plan or a check-in saved meanwhile shows at once.
  const readSessionInputs = async (eventId: string): Promise<TurnInputs> => {
    const { historyWindow, historyChars } = SESSION_MODE
    const [stored, timeZone, walk] = await Promise.all([
      readReplayHistory(conversationId, historyWindow),
      readTimeZone(),
      readSessionWalk(userId, eventId),
    ])
    const history = boundHistory(stored, historyChars, historyWindow.block)
    return {
      messages: buildChatMessages(
        toModelTurns(history),
        buildSessionContext(walk, new Date(), timeZone),
      ),
      instructions: buildChatInstructions(SESSION_MODE.buildSystem()),
      tools: buildSessionTools(walk),
    }
  }
  const readAdvisorInputs = async (): Promise<TurnInputs> => {
    // Started here and awaited last, so it runs beside the reads below.
    const gearRead = readGear(userId, conversationId)
    // Cut-off markers (#894) are left out in SQL. Empty reply rows are read
    // inside the window but take no slot of it (#898, cybond-specs#52).
    const history = await readReplayHistory(conversationId, advisor.historyWindow)
    // The person's zone, as the caller works it out, dates the context block and
    // sets the week getHabits/getWeekSchedule count in (#85).
    const timeZone = await readTimeZone()
    // cybond-specs#52: one ref table for this request only, never stored. The
    // context block names its events by these short refs and the tools resolve
    // them back through the same table, so a ref means nothing to any other
    // request or user.
    const refs = createTurnRefs()
    const contextBlock = await advisor.buildContext(userId, timeZone, refs)
    // A Retry finishes what is missing and repeats nothing: its tools check
    // what was saved since the question, and Cy reads what changed since, in a
    // note after the context block. Built after it, so the context's refs keep
    // their numbers; never in the system prompt, so the cached prefix holds.
    const since = retrying ? retrySince(history) : undefined
    const opening =
      since === undefined
        ? contextBlock
        : `${contextBlock}\n\n${await retryNote({ userId, since, timeZone, refs })}`
    const gear = await gearRead
    return {
      // Text only, empty rows dropped, same-role turns joined, user turn first.
      // cybond-specs#52: the context block, built for this request only and
      // never stored, opens the newest user turn; the reply before that turn
      // carries the history's cache breakpoint.
      messages: buildChatMessages(toModelTurns(history), opening),
      // The stable, cached system prompt.
      instructions: buildChatInstructions(advisor.buildSystem()),
      // cybond-specs#52: updateEvent and deleteEvent write only when the turn
      // just stored is an older card's [CONFIRM] line. The same tools go to
      // the model either way: the gate is data, so the cached prefix holds.
      // cybond-specs#60: proposeChanges leaves out a move a card confirmed in
      // the replayed history already made. The window opens on a typed user
      // turn, so it holds the confirms of every request the model still sees.
      tools: pickTools(
        buildChatTools(userId, timeZone, requestStartedAt, refs, {
          legacyConfirm: isConfirmSignal(message),
          confirmed: confirmedSummaries(
            history
              .filter(({ role }) => role === 'user')
              .map(({ content }) => extractText(content)),
          ),
          gear,
          ...(since !== undefined && { retry: { since } }),
        }),
        toolNamesFor(advisor.toolNames, gear),
      ),
    }
  }
  return sessionEventId ? readSessionInputs(sessionEventId) : readAdvisorInputs()
}
