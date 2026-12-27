import { randomUUID } from 'node:crypto'
import type { AnthropicLanguageModelOptions } from '@ai-sdk/anthropic'
import { after, type NextRequest } from 'next/server'
import { auth } from '@/auth'
import { db } from '@/db'
import { users, messages, conversations } from '@/db/schema'
import { eq, and, isNull } from 'drizzle-orm'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import {
  APICallError,
  RetryError,
  StreamProviderError,
  streamText,
  isStepCount,
  toUIMessageStream,
  createUIMessageStreamResponse,
  type LanguageModelUsage,
  type StreamTextEndEvent,
  type TextStreamPart,
  type ToolSet,
  type UIMessageChunk,
} from 'ai'
import { isCardLine, isConfirmSignal, isRecordOnlySignal } from '@/lib/chat/card-signal'
import { proposalTrace, stopAfterProposal } from '@/lib/chat/proposal-stop'
import { stopAfterCappedStep } from '@/lib/chat/step-cap'
import { REFUSED_FINISH_REASON } from '@/lib/chat/finish-reason'
import { getGearSummary } from '@/lib/chat/gear-summary'
import { getMode } from '@/lib/chat/modes'
import { toolNamesFor } from '@/lib/chat/modes/advisor-core'
import { SESSION_MODE } from '@/lib/chat/modes/session'
import { buildSessionContext } from '@/lib/chat/session-context'
import { buildSessionTools } from '@/lib/chat/session-tools'
import { buildChatTools, retryNote, pickTools } from '@/lib/chat/tools'
import { retrySince } from '@/lib/chat/retry-since'
import { createTurnRefs } from '@/lib/chat/turn-refs'
import { MODEL_TIERS, type ModelTier, type ModelTierConfig } from '@/lib/chat/model-tiers'
import { chatRequestSchema } from '@/lib/schemas/chat'
import { extractText } from '@/lib/chat/message-content'
import { confirmedSummaries } from '@/lib/chat/change-proposal'
import { conversationTitleFrom } from '@/lib/chat/conversation-title'
import {
  boundHistory,
  buildChatInstructions,
  buildChatMessages,
  endsUnanswered,
  toModelTurns,
  withNewestToolResultBreakpoint,
} from '@/lib/chat/request-parts'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import { turnDeadlineMs } from '@/lib/chat/reply-pending'
import { CUT_OFF_METADATA, CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import { createTurnTally, STOPPED_EARLY_METADATA, stepsEnding } from '@/lib/chat/turn-ending'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { getTokenBalance, storeChargedReply } from '@/server/queries/tokens'
import { readReplayHistory, readResentTurn, storeUserTurn } from '@/server/queries/chat-turns'
import { readSessionWalk, sessionLinkOf } from '@/server/session-walk'
import { bumpConversationExpiryForUser } from '@/server/queries/conversation-expiry'
import {
  ERROR_PART_WAIT_MS,
  FAILED_FINISH_REASON,
  NOT_CHARGED_NO_ROW,
  safeLogError,
  safeLogInfo,
  settleCancelledTurn,
  weighStep,
  weighUsage,
  type CompletedStep,
} from '@/server/chat-settle'
import { ProviderStreamCutError, withCutStreamsEnded } from '@/server/chat-provider-stream'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { acquireChatTurnLock, getChatTurnInFlight } from '@/server/chat-turn-lock'
import {
  HTTP_CONFLICT,
  MESSAGE_STORED_BODY,
  REPLY_ANSWERED_BODY,
  turnInFlightBody,
} from '@/lib/chat/turn-in-flight'

// #48: a turn outlives its request, so the function's limit is pinned here,
// not left to the platform default; the turn's deadline (CHAT_TURN_DEADLINE_MS,
// 270 s, also counted from the start of the request, #883) fits inside it with
// room for the settle. A segment config value must be a literal.
export const maxDuration = 300

/** How long a turn waits for the gear read, from the read's start. */
const GEAR_READ_LIMIT_MS = 2_000

const MIN_CREDITS = 1
const INSUFFICIENT_TOKENS_ERROR = 'insufficient_tokens'
const HTTP_PAYMENT_REQUIRED = 402
type StreamPart = TextStreamPart<ToolSet>
// The provider's finish reason for a reply cut off with no error.
const INTERRUPTED_FINISH_REASON = 'interrupted'
// #894 owner ruling, "cap reply length": the output cap of each provider call
// (one per step; adaptive thinking counts toward it). A scheduling reply runs
// a few hundred tokens. A step that hits the cap finishes 'length', which ends
// the turn: the SDK runs none of its tool calls, and stopAfterCappedStep keeps
// a call it rejected there (bad or cut-off input) from feeding another step.
// cybond-specs#60: such a turn is failed and uncharged, whatever its earlier
// steps said, unless it drew a card (answered) or wrote to the calendar
// (charged, and Cy stopped early): see `turnEnding` below. Sized so a capped
// turn ends inside the turn deadline: four short tool steps (~1,000 tokens
// each) plus one capped step is ~8,100 tokens, ~205 s at a conservative 40
// tokens/s (Opus; Sonnet is faster).
const MAX_OUTPUT_TOKENS_PER_STEP = 4096
// Both tiers run at effort medium, set explicitly: the published 5.6 guidance
// is to start there, and effort levels do not map one to one onto the older
// models'. Adaptive thinking counts toward MAX_OUTPUT_TOKENS_PER_STEP, so a
// higher level eats more of the cap. Medium is also the 5.6 API default, the
// level the eval harness (which sends no effort) measures a turn at. Effort is
// the only thinking control set here; the provider adds the adaptive thinking
// field itself. The 5.6 models think adaptively, always, and any other thinking
// parameter (disabled, between_tools, a token budget) is a 400 there, as is a
// forced tool choice, so neither is set.
const CHAT_PROVIDER_OPTIONS = {
  anthropic: { effort: 'medium' },
} as const satisfies { anthropic: AnthropicLanguageModelOptions }

// The stream error types @ai-sdk/anthropic maps to a status, plus Anthropic's
// documented `timeout_error` (504), which the SDK does not map (#540, #547). A
// stream error's `type` is logged only when it is one of these, never free text.
const PROVIDER_ERROR_TYPES: ReadonlySet<unknown> = new Set([
  'api_error',
  'overloaded_error',
  'rate_limit_error',
  'request_too_large',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'billing_error',
  'invalid_request_error',
  'timeout_error',
])
const isProviderErrorType = (value: unknown): value is string => PROVIDER_ERROR_TYPES.has(value)

// What a stream error log may add to the error name: typed values only.
interface StreamErrorFields {
  statusCode?: number
  isRetryable?: boolean
  errorType?: string
  causeName?: string
}

// A finished turn's weighted usage before the tier multiplier, and whether it
// had to be summed from the completed steps because the total would not weigh.
interface FinishedTurnWeight {
  readonly raw: number
  readonly fromSteps: boolean
}
// The usage log's `weighedFrom` value on that fallback; the field is absent otherwise.
const WEIGHED_FROM_STEPS = 'steps'
// The info log of a charged reply stored as the empty row after its text
// failed to store twice (#871): the user is charged for a reply they cannot see.
const STORED_EMPTY_AFTER_FAILED_WRITE = 'chat reply stored empty after a failed write'
// The error log of an after() that would not take a finished turn's settle (#360).
const SETTLE_AFTER_FAILED = 'Failed to register the chat turn settle with after()'
// The error log of a finished turn's settle step that threw (#898).
const SETTLE_FAILED = 'Failed to settle a finished chat turn'
// The info log of an error part sent before its turn had ended (#898).
const ERROR_SENT_BEFORE_TURN_ENDED = 'chat error part sent before its turn ended'
// What an error part's wait answers when ERROR_PART_WAIT_MS ran out first (#898).
const WAIT_OVER = Symbol('error part wait over')

// A finished turn's reply as the person got it: its text, and whether any
// step called a tool (a card, a chart, or work done).
interface TurnReply {
  readonly text: string
  readonly calledTool: boolean
}

// What the model call is built from, read after the user turn is stored.
interface TurnInputs {
  readonly messages: ReturnType<typeof buildChatMessages>
  readonly instructions: ReturnType<typeof buildChatInstructions>
  readonly tools: ReturnType<typeof pickTools>
}

// A recorded card line's whole answer: a turn that ends with nothing to show,
// which the browser's useChat settles as a finished turn with no reply.
function recordedLineStream(): ReadableStream<UIMessageChunk> {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: 'start' })
      controller.enqueue({ type: 'finish', finishReason: 'stop' })
      controller.close()
    },
  })
}

/**
 * The person's gear for one turn. A read that fails, or is not back within the
 * limit, costs the turn its gear tool, never its answer: null, as with no gear.
 */
async function readGear(conversationId: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new DOMException('The gear read took too long', 'TimeoutError')),
      GEAR_READ_LIMIT_MS,
    )
  })
  try {
    return await Promise.race([getGearSummary(), limit])
  } catch (err) {
    safeLogError('Chat gear read failed', err, { conversationId })
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  // The turn deadline counts from here, as maxDuration does (#883).
  const requestStartedAt = Date.now()
  const session = await auth()
  if (!session?.user?.id) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Fail CLOSED: this route spends model credits, so no limiter means no run.
  // Checked BEFORE the body parse on purpose (#383): a malformed body still pays a slot.
  const limit = await checkRateLimit(session.user.id, { failClosed: true })
  if (limit === 'unavailable') {
    return Response.json({ error: UNAVAILABLE_MESSAGE }, { status: 503 })
  }
  if (limit === 'limited') {
    return Response.json({ error: 'Rate limited' }, { status: 429 })
  }

  // A body that is not JSON is the caller's mistake: a 400 like any other
  // invalid request, not a 500 (#425).
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'Invalid request' }, { status: 400 })
  }
  const parseResult = chatRequestSchema.safeParse(body)
  if (!parseResult.success) {
    return Response.json({ error: 'Invalid request' }, { status: 400 })
  }
  const { messages: incomingMessages, conversationId, trigger } = parseResult.data

  const user = await db.query.users.findFirst({ where: eq(users.id, session.user.id) })
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 })

  const userId = session.user.id
  // conversationId is a required uuid per chatRequestSchema, so it is always defined.
  // Ownership guard AND tier source: only the owning user's live conversation resolves.
  // A foreign, missing, or soft-deleted conversation yields no row → 403 (no message written).
  const [conversation] = await db
    .select({ model: conversations.model, sessionEventId: sessionLinkOf(conversationId) })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        eq(conversations.userId, userId),
        isNull(conversations.deletedAt),
      ),
    )
  if (!conversation) return Response.json({ error: 'Not found' }, { status: 403 })
  // cybond-specs#5: a chat opened with "Walk me through it" carries the event it
  // was opened for and runs in the session mode, for good; every other chat is
  // the advisor's, unchanged.
  const { sessionEventId } = conversation
  const advisor = getMode('advisor')
  const mode = sessionEventId ? SESSION_MODE : advisor

  // cybond-specs#48: a turn outlives its request, so a Retry after a dropped
  // connection, or a second tab, could start a second paid turn while the
  // first still runs. One turn per user: taken before anything is stored, so
  // a refused POST stores, runs and charges nothing. Fails CLOSED like the
  // limiter: a lock that cannot be read refuses the turn. Every end of the
  // turn below frees it; its TTL is the backstop. The lock is per user, so the
  // 409 says whether the turn in flight is in this conversation (#48 review).
  const lock = await acquireChatTurnLock(userId, conversationId)
  if (lock.status === 'busy') {
    const inFlight = await getChatTurnInFlight(userId)
    return Response.json(turnInFlightBody(inFlight, conversationId), { status: HTTP_CONFLICT })
  }
  if (lock.status === 'unavailable') {
    return Response.json({ error: UNAVAILABLE_MESSAGE }, { status: 503 })
  }
  // A pre-existing row whose model is the removed 'haiku' (or otherwise unknown)
  // has no MODEL_TIERS entry — fall back to Sonnet ×1 so it bills correctly.
  const tierConfig: ModelTierConfig =
    MODEL_TIERS[conversation.model as ModelTier] ?? MODEL_TIERS.sonnet

  // messages is guaranteed non-empty (schema `.min(1)`), so the last element is defined.
  // The schema admits user turns only; only that one user turn is stored.
  const lastMessage = incomingMessages[incomingMessages.length - 1]!
  // cybond-specs#52: a card line that only records what its card already did
  // (a confirmed write, a denial with no reason) is stored for the next turn's
  // history and answered with no model call, so it reads no balance and is
  // never charged. It still takes the limiter, the lock and the dedupe below,
  // so the card-line queue's 409 retry and the one-row store hold for it too.
  // Set under the lock, below: a line sent past a question that failed or was
  // cut off takes the paid path, so its reply answers that question too.
  let recordOnly = false
  // The turn runs a question again whose reply was cut off, so the first try
  // may have saved some of what it asked: a Retry that finds its message
  // stored, or a Retry or a card line (a reasoned denial too) whose reply also
  // answers the question before it. A message as first typed is never one,
  // whatever its words.
  let retrying = false
  // A Retry after a refused or failed turn resends the user turn the first
  // request stored; storing it again doubles the question (#334, #353). A
  // Retry whose turn ended answered (a proxy's 502 after the route had the
  // POST, or a tab on an older bundle after a lost connection) is refused:
  // answering it would ask and charge twice; a reload shows the reply (#48
  // review). Only a Retry is checked, and only the newest rows of the
  // caller's own conversation count, so a typed message, even with the same
  // text, is always stored. The user row carries the client's own id for the
  // turn, which a Retry resends, so a Retry of an identical question
  // that was never stored is answered, not refused (#885). That id is unique
  // per conversation and the store is insert-first (#878): a POST of a
  // message already stored there (a resend after its reply landed, a stale
  // tab's Retry, two POSTs at once) stores, runs and charges nothing, by the
  // index alone, and is told so: its turn may or may not have been answered.
  // A user turn that fails to store leaves no turn: only the lock is freed.
  try {
    // The balance is read once, under the lock (#877): a read before it could
    // miss a turn that ended in between and spent the last credit. It still
    // runs before anything is stored or run. A read that throws refuses the
    // turn, like a store that fails below.
    const endsOnQuestion = async (): Promise<boolean> =>
      endsUnanswered(await readReplayHistory(conversationId, mode.historyWindow))
    const pastUnanswered = isCardLine(lastMessage.content) && (await endsOnQuestion())
    recordOnly = isRecordOnlySignal(lastMessage.content) && !pastUnanswered
    if (!recordOnly && (await getTokenBalance(userId)) < MIN_CREDITS) {
      await lock.release()
      return Response.json({ error: INSUFFICIENT_TOKENS_ERROR }, { status: HTTP_PAYMENT_REQUIRED })
    }
    const resent =
      trigger === 'regenerate-message'
        ? await readResentTurn(userId, conversationId, lastMessage.content, lastMessage.id)
        : 'unstored'
    if (resent === 'answered') {
      await lock.release()
      return Response.json(REPLY_ANSWERED_BODY, { status: HTTP_CONFLICT })
    }
    // A Retry of a message refused before it was stored, sent past a question
    // whose reply was cut off. Read before this turn's own row is stored.
    const resentPastQuestion =
      !pastUnanswered &&
      trigger === 'regenerate-message' &&
      resent === 'unstored' &&
      (await endsOnQuestion())
    if (
      resent === 'unstored' &&
      !(await storeUserTurn(conversationId, lastMessage.content, lastMessage.id))
    ) {
      await lock.release()
      return Response.json(MESSAGE_STORED_BODY, { status: HTTP_CONFLICT })
    }
    retrying = resent === 'stored' || pastUnanswered || resentPastQuestion
  } catch (err) {
    await lock.release()
    throw err
  }

  // Never throws: a failure, and a logger that throws while reporting it,
  // cannot skip what comes after (#460).
  const bumpExpiry = async (): Promise<void> => {
    try {
      // Titles an untitled conversation too, so a chat left while its first
      // reply streams still gets the title ChatSurface would give it (#237).
      await bumpConversationExpiryForUser(
        userId,
        conversationId,
        conversationTitleFrom(lastMessage.content),
      )
    } catch (err) {
      safeLogError('Failed to bump conversation expiry', err, { conversationId })
    }
  }
  // Every end of a turn bumps the conversation's expiry, then frees the lock
  // the chat page reads to tell a reply still in flight (#48): a settle does,
  // after its charge or its cut-off marker, and so does any end without one,
  // below. The release
  // never throws either. turnEnded resolves once the lock is free; the
  // browser's error part waits for it (#883, below).
  let markTurnEnded!: () => void
  const turnEnded = new Promise<void>((resolve) => {
    markTurnEnded = resolve
  })
  const endTurn = async (): Promise<void> => {
    await bumpExpiry()
    await lock.release()
    markTurnEnded()
  }
  // #48 review: a throw from here to the model call, streamText's own
  // included, ends the turn with no settle, so it ends on the way out; the
  // error is rethrown as before.
  const orEndTurn = async <T>(step: () => T | Promise<T>): Promise<T> => {
    try {
      return await step()
    } catch (err) {
      await endTurn()
      throw err
    }
  }
  if (recordOnly) {
    await endTurn()
    return createUIMessageStreamResponse({ stream: recordedLineStream() })
  }
  // cybond-specs#5: the session is read again for every turn, as the caller's
  // own, so an edited plan or a check-in saved meanwhile shows at once.
  const readSessionInputs = async (eventId: string): Promise<TurnInputs> => {
    const { historyWindow, historyChars } = SESSION_MODE
    const [stored, timeZone, walk] = await Promise.all([
      readReplayHistory(conversationId, historyWindow),
      getViewerTimeZone(),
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
    const gearRead = readGear(conversationId)
    // Cut-off markers (#894) are left out in SQL. Empty reply rows are read
    // inside the window but take no slot of it (#898, cybond-specs#52).
    const history = await readReplayHistory(conversationId, advisor.historyWindow)
    // The viewer's zone (tz cookie, UTC fallback) dates the context block and
    // sets the week getHabits/getWeekSchedule count in (#85).
    const timeZone = await getViewerTimeZone()
    // cybond-specs#52: one ref table for this request only, never stored. The
    // context block names its events by these short refs and the tools resolve
    // them back through the same table, so a ref means nothing to any other
    // request or user.
    const refs = createTurnRefs()
    const contextBlock = await advisor.buildContext(timeZone, refs)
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
          legacyConfirm: isConfirmSignal(lastMessage.content),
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
  const inputs = await orEndTurn(() =>
    sessionEventId ? readSessionInputs(sessionEventId) : readAdvisorInputs(),
  )

  // Set by streamText's onError, which fires for every error part. A later
  // step's call that fails before any output ends the stream with an error
  // part and no finish part, so onEnd then sees the last good step's finish
  // reason (e.g. 'tool-calls'), not 'error'.
  let streamErrored = false
  // The connection to the model was lost before its reply had finished: the
  // provider's stream threw or closed (a ProviderStreamCutError, src/server/
  // chat-provider-stream.ts), or it finished 'interrupted' (#352). Such a turn
  // stores a cut-off marker, as one its deadline cuts does, so a reload shows
  // the same row and Retry as the page that sent it.
  let connectionCut = false
  // Text characters the current step has streamed; a finished step's count is
  // dropped before the SDK records it, so it is never charged twice (#354).
  let stepChars = 0
  // Steps the SDK has finished, as onStepEnd hands them over: a finished
  // turn whose total usage cannot be weighed charges these (#433).
  const completedSteps: CompletedStep[] = []
  // A turn ends through onEnd, or through onAbort when its deadline cuts it
  // short; the SDK runs one or the other, never both. A client that leaves
  // ends neither (#48): the turn runs on and lands through onEnd. One flag
  // across both: a turn settles once, so nothing stores or charges it twice.
  let settled = false
  const settle = (): boolean => {
    if (settled) return false
    settled = true
    return true
  }
  // The settle guards (safeLogError, safeLogInfo, weighStep) and the
  // cancelled-turn settle live in src/server/chat-settle.ts (#530).
  // The two stream onError logs (#531): the error name plus, for the AI SDK's
  // APICallError only, its numeric status and retry flag, so overload,
  // rate-limit and auth failures can be told apart. An AI_RetryError (what a
  // call that failed after its retries throws) adds the same two from its last
  // error when that is an APICallError; an AI_StreamProviderError (a provider
  // error mid-stream) adds only its `type`, when it is a known one (#540); a
  // ProviderStreamCutError adds the name of what the stream threw, if it did.
  // Never a message, body, data, code, headers, cause, url or request values
  // (provider text). The fields are read inside the guard, so a getter that
  // throws costs only these fields.
  const safeLogStreamError = (message: string, err: unknown): void => {
    try {
      const fields: StreamErrorFields = {}
      try {
        const callError = RetryError.isInstance(err) ? err.lastError : err
        if (APICallError.isInstance(callError)) {
          const { statusCode, isRetryable } = callError
          if (typeof statusCode === 'number') fields.statusCode = statusCode
          if (typeof isRetryable === 'boolean') fields.isRetryable = isRetryable
        } else if (StreamProviderError.isInstance(err)) {
          const { type } = err
          if (isProviderErrorType(type)) fields.errorType = type
        } else if (err instanceof ProviderStreamCutError && err.cause !== undefined) {
          // The provider wraps a lost socket in an APICallError of its own.
          const { cause } = err
          const wrapped = APICallError.isInstance(cause) && cause.cause !== undefined
          fields.causeName = errorName(wrapped ? cause.cause : cause)
        }
      } catch {
        // Unreadable fields: log the name alone.
      }
      logger.error({ errorName: errorName(unwrapQueryError(err)), ...fields }, message)
    } catch {
      // Nothing left to report to.
    }
  }
  // #433: as weighStep does for one step (#390), so for a finished turn. Its
  // usage is the sum of its steps', so when the total cannot be weighed the
  // steps are weighed one by one instead:
  // the same charge, less any step that cannot be weighed either. The usage
  // log is flagged when that happened (a ruling recorded on #433).
  const weighFinishedTurn = (usage: LanguageModelUsage): FinishedTurnWeight => {
    try {
      return { raw: weighUsage(usage), fromSteps: false }
    } catch (err) {
      safeLogError('Failed to weigh a turn — charging its completed steps', err)
      const raw = completedSteps.reduce(
        (sum, step) => sum + weighStep(step, 'Failed to weigh a finished step — step not charged'),
        0,
      )
      return { raw, fromSteps: true }
    }
  }
  // The turn's one reply row, and its ids when it is charged: fixed for the
  // turn, so the empty-row repeat below (#886) after a write whose answer was
  // lost stores and charges nothing more (#871).
  const replyIds = { replyId: randomUUID(), chargeId: randomUUID() }
  // Stores the turn's one reply row; with a charge, the row and the charge go
  // in one write (#871), so a reply is never stored uncharged, nor charged
  // unstored. True when it stored. Never throws: a failure, and a logger that
  // throws while reporting it, cannot skip what comes after (#460).
  const storeReply = async (content: string, charge: number | null): Promise<boolean> => {
    try {
      if (charge === null) {
        await db.insert(messages).values({ conversationId, role: 'assistant', content })
      } else {
        await storeChargedReply(userId, charge, { conversationId, content, ...replyIds })
      }
      return true
    } catch (err) {
      // By name only: a failed write's error can carry the reply text.
      safeLogError('Failed to persist assistant message', err, { conversationId })
      return false
    }
  }
  // Stores a cut turn's marker row (#894). Never throws: a failure costs
  // only the marker, and a reload shows the question alone.
  const storeCutOff = async (): Promise<void> => {
    try {
      await db.insert(messages).values({ conversationId, role: CUT_OFF_ROLE, content: '' })
    } catch (err) {
      safeLogError('Failed to store the cut-off marker', err, { conversationId })
    }
  }
  // A turn cut short by its deadline (src/server/chat-settle.ts): never
  // charged, it stores its cut-off marker (#894). The cut step's text count
  // is read here, as the turn settles, for the usage log.
  const settleCancelled = (steps: readonly CompletedStep[]): void => {
    settleCancelledTurn(steps, {
      settle,
      cutStepChars: stepChars,
      tier: tierConfig.tier,
      multiplier: tierConfig.multiplier,
      modeName: mode.name,
      storeCutOff,
      bumpExpiry: endTurn,
    })
  }
  // A finished turn's reply row, its charge and its usage log (#871, #886).
  const storeFinishedTurn = async ({
    responseMessages,
    usage,
    finishReason,
    steps,
  }: StreamTextEndEvent<ToolSet>): Promise<void> => {
    // A refusal (Anthropic stop_reason 'refusal') ends normally with this
    // finish reason, sometimes after part of a reply. It is no answer, so
    // nothing is stored as one; the client shows its refused state (#275).
    // Owner ruling: the user is not charged for it; its usage is still logged
    // below as our cost. The balance and rate gates above ran as for any turn.
    const refused = finishReason === REFUSED_FINISH_REASON
    if (refused) {
      safeLogInfo('chat turn refused', () => ({ conversationId, tier: tierConfig.tier }))
    }
    // A provider error mid-stream (#335) is a turn the user never got: like a
    // refusal it is neither stored nor charged, and its usage is still logged
    // as our cost. When the FIRST call fails before any output, onEnd never
    // runs; a later step failing that way reaches onEnd via streamErrored.
    // A stream cut off with no error (#352) is the same: a turn not given.
    if (finishReason === INTERRUPTED_FINISH_REASON) connectionCut = true
    // Persist assistant TEXT only. A proposeEvent turn yields a multi-part
    // response (assistant tool-call + tool-result + optional final text);
    // storing those blocks persists a dangling tool_use that breaks replay.
    // The approval card is UI-only and its outcome re-enters as the user's
    // [CONFIRMED]/[DENY] text, so the model needs none of the tool blocks.
    // responseMessages aggregates every step, so multi-step tool turns still
    // yield their final assistant text. A reply that cannot be read has no
    // text stored (#886, below), and cannot skip the bump (#460).
    const readReply = (): TurnReply | null => {
      try {
        const replies = responseMessages.filter((m) => m.role === 'assistant')
        return {
          text: replies
            .map((m) => extractText(m.content))
            .join('')
            .trim(),
          calledTool: replies.some(
            (m) => Array.isArray(m.content) && m.content.some((part) => part.type === 'tool-call'),
          ),
        }
      } catch (err) {
        safeLogError('Failed to read the assistant reply — not stored', err)
        return null
      }
    }
    // cybond-specs#52: a turn that drew a card stores a server-built
    // line naming each proposal after any text the turn had,
    // so the next request and a reload keep what the card showed. It is not
    // streamed: live, the card shows it already. A trace that cannot be built
    // costs only the trace, never the reply.
    const readTrace = (): string => {
      try {
        return proposalTrace(steps)
      } catch (err) {
        safeLogError('Failed to name the proposal — reply stored without it', err)
        return ''
      }
    }
    const read = readReply()
    const trace = read === null ? '' : readTrace()
    const reply =
      read === null ? null : { ...read, text: [read.text, trace].filter(Boolean).join('\n') }
    const assistantText = reply?.text ?? null
    // cybond-specs#60: a turn whose LAST step hit the step cap (finish
    // 'length', #894) or ended with nothing said gave the person no answer,
    // whatever its earlier steps said or read; nor did one that stopped at its
    // step limit on tool calls with nothing shown. It is failed like the turns
    // below, so the browser offers Retry (toClient) and its Retry runs,
    // uncharged twice. A card drawn earlier keeps it answered (an empty row
    // when it said nothing, below); a calendar write keeps it charged, as its
    // Retry would write twice, and the browser is told Cy stopped early. A
    // refusal stays a refusal. `blank` (no text and no tool call at all, the
    // case adaptive thinking that used the whole cap leaves) is one such turn,
    // flagged in the usage log.
    const blank = !refused && reply !== null && reply.text === '' && !reply.calledTool
    const turnEnding = stepsEnding(steps)
    const cutShort = !refused && turnEnding === 'failed'
    const failed =
      finishReason === FAILED_FINISH_REASON || streamErrored || connectionCut || cutShort
    const unanswered = refused || failed

    // v7 aggregates usage across ALL steps. Cache weighting × tier
    // multiplier is ceiled exactly once so the two weightings share a
    // single rounding step. A refused or failed turn is weighed and logged
    // as our cost, never charged.
    let charge: number | null = null
    if (usage) {
      const weight = weighFinishedTurn(usage)
      const total = Math.ceil(weight.raw * tierConfig.multiplier)
      safeLogInfo('chat token usage', () => ({
        usage,
        weighted: total,
        tier: tierConfig.tier,
        mode: mode.name,
        refused,
        failed,
        ...(blank && { blank: true }),
        ...(turnEnding !== 'answered' && { ending: turnEnding }),
        ...(weight.fromSteps && { weighedFrom: WEIGHED_FROM_STEPS }),
      }))
      if (!unanswered) charge = total
    }
    // Empty text (the model only called a tool and said nothing) stores an
    // empty row when the turn is charged (cybond-specs#48): it marks the
    // turn answered, so its Retry is refused as one whose reply landed
    // rather than answered and charged twice. Replay drops it, and the
    // panel draws nothing for it. An uncharged turn stores nothing.
    const answered =
      !unanswered && assistantText !== null && (assistantText !== '' || charge !== null)
    const hasText = answered && assistantText !== ''
    let recorded = false
    if (answered) recorded = await storeReply(assistantText, charge)
    if (charge !== null) {
      // #871: a charged reply whose write failed is written once more with
      // its text. Its ids are fixed, so a first write that landed but lost
      // its answer makes this a no-op, never a second charge.
      if (!recorded && hasText) recorded = await storeReply(assistantText, charge)
      // #886: a charged turn whose reply could not be read, or whose writes
      // failed, gets that empty row instead, for the same reason. The row
      // and its charge are one write (#871): a charged turn with no row at
      // all would be run and charged again by its Retry, so it is not charged.
      if (!recorded) {
        recorded = await storeReply('', charge)
        if (recorded && hasText)
          safeLogInfo(STORED_EMPTY_AFTER_FAILED_WRITE, () => ({ conversationId }))
      }
      if (!recorded) safeLogInfo(NOT_CHARGED_NO_ROW, () => ({ conversationId }))
    }
  }
  // The end of a turn its deadline did not cut. One that lost its connection
  // to the model stores its marker first, so the error part, sent once the
  // turn has ended, never beats it. Neither step throws.
  const endUnabortedTurn = async (): Promise<void> => {
    if (connectionCut) await storeCutOff()
    await endTurn()
  }
  // A finished turn's settle (onEnd, below), once it is marked settled: its
  // reply row and charge, its usage log, then the end of the turn. #898: the
  // end runs in a finally, so a step that throws (each is guarded today)
  // still frees the lock rather than leaving it to its TTL; the throw is
  // logged by name, and the settle never rejects.
  const settleFinishedTurn = async (event: StreamTextEndEvent<ToolSet>): Promise<void> => {
    try {
      await storeFinishedTurn(event)
    } catch (err) {
      safeLogError(SETTLE_FAILED, err, { conversationId })
    } finally {
      await endUnabortedTurn()
    }
  }
  const startTurn = () =>
    streamText({
      model: withCutStreamsEnded(tierConfig.model),
      // The mode declares maxSteps; v7 expresses the step cap as a stop condition.
      // cybond-specs#52: a drawn proposal card is the turn's answer.
      stopWhen: [isStepCount(mode.maxSteps), stopAfterProposal, stopAfterCappedStep],
      maxOutputTokens: MAX_OUTPUT_TOKENS_PER_STEP,
      providerOptions: CHAT_PROVIDER_OPTIONS,
      tools: inputs.tools,
      instructions: inputs.instructions,
      messages: inputs.messages,
      // cybond-specs#52: from step 2 on, a cache breakpoint on the newest tool
      // result, so each step reads the one before it from the cache.
      prepareStep: ({ messages }) => ({ messages: withNewestToolResultBreakpoint(messages) }),
      // #48: the request's abort signal is NOT passed. A reload, a closed tab or
      // a dropped connection leaves the turn running, so the reply is stored
      // and charged once, through onEnd, for the page to pick up. The deadline
      // is the only abort, and it ends the turn through onAbort. Its time
      // runs from the start of the request, so setup can't eat the settle's.
      timeout: turnDeadlineMs(requestStartedAt, Date.now()),
      onChunk: ({ chunk }) => {
        if (chunk.type === 'text-delta') stepChars += chunk.text.length
      },
      onStepEnd: (step) => {
        completedSteps.push(step)
        stepChars = 0
      },
      // By name only, through the guard (#524). The SDK swallows a throw from
      // this callback; the UI stream's onError below has no such catch.
      onError: ({ error }) => {
        streamErrored = true
        if (error instanceof ProviderStreamCutError) connectionCut = true
        safeLogStreamError('streamText error', error)
      },
      // The deadline cut the turn short (#354, #48).
      onAbort: ({ steps }) => {
        settleCancelled(steps)
      },
      // #360: a client that leaves, or the deadline passing, may end the
      // response while settleFinishedTurn still writes the reply and its
      // charge, and a serverless function can then be frozen. So the settle
      // is after()'s own work from the start, registered before anything is
      // awaited, as a cancelled turn's is, not held only through the
      // generation below. It never rejects; it is returned too, so the SDK
      // ends the stream only once it has run.
      onEnd: (event) => {
        if (!settle()) return
        const work = settleFinishedTurn(event)
        try {
          after(work)
        } catch (err) {
          safeLogError(SETTLE_AFTER_FAILED, err)
        }
        return work
      },
    })
  const result = await orEndTurn(startTurn)

  // #48: the SDK keeps every part for each reader, so this reader runs the
  // turn to its end whether or not the client is still reading the response.
  // after() holds the function open until it does. A throw from after() (no
  // request scope) costs only that; the turn still runs while the process does.
  // The SDK settles a turn (onEnd or onAbort) before its stream ends, so a
  // turn still unsettled here ended with neither: a first provider call that
  // failed before any output. It settles here, uncharged: the bump and the
  // lock release alone, after its cut-off marker if its connection was lost.
  const generation = (async (): Promise<void> => {
    try {
      await result.consumeStream()
    } finally {
      if (settle()) await endUnabortedTurn()
    }
  })()
  try {
    after(generation)
  } catch (err) {
    safeLogError('Failed to register the chat turn with after()', err)
  }

  // An error part's wait (#883, below): the turn's end, or ERROR_PART_WAIT_MS,
  // whichever comes first (#898). The timer is cleared once either does.
  const turnEndedOrWaitOver = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const waitOver = new Promise<typeof WAIT_OVER>((resolve) => {
      timer = setTimeout(() => resolve(WAIT_OVER), ERROR_PART_WAIT_MS)
    })
    try {
      if ((await Promise.race([turnEnded, waitOver])) === WAIT_OVER) {
        safeLogInfo(ERROR_SENT_BEFORE_TURN_ENDED, () => ({ conversationId }))
      }
    } finally {
      clearTimeout(timer)
    }
  }
  // What this reader has seen of the turn (cybond-specs#60): what its last
  // step said, and what the turn drew and wrote, read as the settle reads its
  // steps; and any error part. A turn whose last step was cut by the cap, said
  // nothing or only called tools with nothing shown in the whole turn, with no
  // card and no write, gave the person nothing, and its settle charges and
  // stores none of it. One that wrote stopped early.
  const tally = createTurnTally()
  let sawError = false
  let stoppedEarly = false
  let sentCut = false
  const finishedUnanswered = (finishReason: string): boolean =>
    finishReason !== REFUSED_FINISH_REASON &&
    finishReason !== FAILED_FINISH_REASON &&
    !sawError &&
    tally.ending() === 'failed'
  // A turn cut short, by its deadline or by the model's connection lost: the
  // page that sent it shows what a reload shows. useChat reads nothing after
  // an error part, and the SDK sends a part's metadata after the part, so the
  // cut-off metadata rides on a raw part, which sends nothing itself (#897).
  const sendCut = (controller: TransformStreamDefaultController<StreamPart>): void => {
    sentCut = true
    controller.enqueue({ type: 'raw', rawValue: null })
  }
  const toClient: Transformer<StreamPart, StreamPart> = {
    // A cut-off turn ends with a plain finish part, which useChat would show
    // as a complete answer; an error part ahead of it makes the client drop
    // the partial reply and offer Retry, as the server stores none of it. A
    // turn its deadline cut ends with an abort part, which useChat ignores
    // altogether, so it gets the same error part (#48 review).
    // #883: the browser offers Retry on an error part, so every one, the
    // stream's own included, waits until the turn has ended and freed the
    // lock: a Retry sent sooner would meet the lock and be told Cy is still
    // answering. The turn ends from the other reader, which this one never
    // holds up, so the wait ends with the settle; it is bounded all the same
    // (#898, ERROR_PART_WAIT_MS), so a turn whose end hangs cannot hold the
    // browser's Retry to the function's limit. A turn whose last step was cut
    // by the cap or said nothing, with no card and no write, gets the same
    // error part (cybond-specs#60): useChat would show its partial reply as
    // complete, with no Retry. One that wrote ends with the stopped-early
    // metadata on its finish part instead. Other parts pass straight through.
    async transform(part, controller) {
      tally.see(part)
      if (part.type === 'finish' && part.finishReason === INTERRUPTED_FINISH_REASON) {
        await turnEndedOrWaitOver()
        sendCut(controller)
        controller.enqueue({ type: 'error', error: new Error('chat stream cut off') })
      } else if (part.type === 'finish' && finishedUnanswered(part.finishReason)) {
        await turnEndedOrWaitOver()
        controller.enqueue({ type: 'error', error: new Error('chat reply blank or cut short') })
      } else if (part.type === 'finish') {
        stoppedEarly = tally.ending() === 'stopped-early'
      } else if (part.type === 'abort') {
        await turnEndedOrWaitOver()
        sendCut(controller)
        controller.enqueue({ type: 'error', error: new Error('chat turn deadline passed') })
      } else if (part.type === 'error') {
        sawError = true
        await turnEndedOrWaitOver()
        if (part.error instanceof ProviderStreamCutError) sendCut(controller)
      }
      controller.enqueue(part)
    },
  }
  return createUIMessageStreamResponse({
    stream: toUIMessageStream({
      stream: result.stream.pipeThrough(new TransformStream<StreamPart, StreamPart>(toClient)),
      // cybond-specs#60: a turn that wrote and then stopped early says so.
      // One cut short says that, for the page that sent it (#897).
      messageMetadata: ({ part }) => {
        if (part.type === 'raw' && sentCut) return CUT_OFF_METADATA
        return part.type === 'finish' && stoppedEarly ? STOPPED_EARLY_METADATA : undefined
      },
      // The error is logged here by name only, through the guard (#524); the
      // browser gets only a fixed plain line.
      onError: (error) => {
        safeLogStreamError('chat stream error', error)
        return CHAT_STREAM_ERROR_MESSAGE
      },
    }),
  })
}
