import { after, type NextRequest } from 'next/server'
import { auth } from '@/auth'
import { db } from '@/db'
import { users, messages, conversations } from '@/db/schema'
import { eq, desc, and, isNull } from 'drizzle-orm'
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
  type TextStreamPart,
  type ToolSet,
} from 'ai'
import { getMode } from '@/lib/chat/modes'
import { buildChatTools, pickTools } from '@/lib/chat/tools'
import { computeWeightedTokens } from '@/lib/chat/token-weights'
import { MODEL_TIERS, type ModelTier, type ModelTierConfig } from '@/lib/chat/model-tiers'
import { chatRequestSchema } from '@/lib/schemas/chat'
import { extractText } from '@/lib/chat/message-content'
import { buildChatInstructions, toModelTurns } from '@/lib/chat/request-parts'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { getTokenBalance, deductTokens } from '@/server/queries/tokens'
import { isStoredTrailingUserTurn } from '@/server/queries/chat-turns'
import { bumpConversationExpiry } from '@/server/actions/conversations'
import { getViewerTimeZone } from '@/server/viewer-zone'

const MIN_CREDITS = 1
type StreamPart = TextStreamPart<ToolSet>
// The AI SDK's finish reason for an Anthropic `refusal` stop reason.
const REFUSED_FINISH_REASON = 'content-filter'
// The AI SDK's finish reason for a step whose provider stream errored, which
// may come after part of a reply has streamed.
const FAILED_FINISH_REASON = 'error'
// The AI SDK's finish reason for a provider stream cut off with no error.
const INTERRUPTED_FINISH_REASON = 'interrupted'
// The cut step of a cancelled turn has no usage; its delivered text is
// charged as output at about this many characters per token, rounded down.
const CHARS_PER_ESTIMATED_TOKEN = 4
// A refused or failed step is a reply the user never got: never charged.
const unpaidFinish = (finishReason: string): boolean =>
  finishReason === REFUSED_FINISH_REASON || finishReason === FAILED_FINISH_REASON

// The stream error types @ai-sdk/anthropic maps to a status (#540). A stream
// error's `type` is logged only when it is one of these, never free text.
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
])
const isProviderErrorType = (value: unknown): value is string => PROVIDER_ERROR_TYPES.has(value)

// What a stream error log may add to the error name: typed values only.
interface StreamErrorFields {
  statusCode?: number
  isRetryable?: boolean
  errorType?: string
}

// WHATWG Streams call a transformer's cancel when its readable side is
// cancelled (Node 22+ runs it; the AI SDK's own UI stream relies on it), but
// TypeScript's DOM lib does not declare it yet.
interface CancellableTransformer extends Transformer<StreamPart, StreamPart> {
  readonly cancel: (reason?: unknown) => void
}

// What a cancelled turn's charge reads off each completed step.
interface CompletedStep {
  readonly usage: LanguageModelUsage
  readonly finishReason: string
}

// A finished turn's weighted usage before the tier multiplier, and whether it
// had to be summed from the completed steps because the total would not weigh.
interface FinishedTurnWeight {
  readonly raw: number
  readonly fromSteps: boolean
}
// The usage log's `weighedFrom` value on that fallback; the field is absent otherwise.
const WEIGHED_FROM_STEPS = 'steps'

// Cache weighting only; the caller applies the tier multiplier and the single
// Math.ceil. v7 usage carries the cache-class split in inputTokenDetails;
// noCacheTokens is the net-of-cache input (mirrors the old promptTokens).
function weighUsage(usage: LanguageModelUsage): number {
  return computeWeightedTokens({
    promptTokens: usage.inputTokenDetails.noCacheTokens ?? 0,
    completionTokens: usage.outputTokens ?? 0,
    cacheReadTokens: usage.inputTokenDetails.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens ?? 0,
  })
}

export async function POST(req: NextRequest): Promise<Response> {
  const session = await auth()
  if (!session?.user?.id) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const balance = await getTokenBalance(session.user.id)
  if (balance < MIN_CREDITS) {
    return Response.json({ error: 'insufficient_tokens' }, { status: 402 })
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
  // Only the persisted 'advisor' mode remains after the quick-schedule teardown,
  // so the route runs a single persisted lane — no mode.persisted branching.
  const mode = getMode('advisor')

  // conversationId is a required uuid per chatRequestSchema, so it is always defined.
  // Ownership guard AND tier source: only the owning user's live conversation resolves.
  // A foreign, missing, or soft-deleted conversation yields no row → 403 (no message written).
  const [conversation] = await db
    .select({ model: conversations.model })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        eq(conversations.userId, userId),
        isNull(conversations.deletedAt),
      ),
    )
  if (!conversation) return Response.json({ error: 'Not found' }, { status: 403 })
  // A pre-existing row whose model is the removed 'haiku' (or otherwise unknown)
  // has no MODEL_TIERS entry — fall back to Sonnet ×1 so it bills correctly.
  const tierConfig: ModelTierConfig =
    MODEL_TIERS[conversation.model as ModelTier] ?? MODEL_TIERS.sonnet

  // messages is guaranteed non-empty (schema `.min(1)`), so the last element is defined.
  // The schema admits user turns only; only that one user turn is stored.
  const lastMessage = incomingMessages[incomingMessages.length - 1]!
  // A Retry after a refused or failed turn resends the user turn the first
  // request stored; storing it again doubles the question (#334, #353). Only a
  // Retry is checked, and only the newest row of the caller's own conversation
  // counts, so a typed message, even with the same text, is always stored.
  const alreadyStored =
    trigger === 'regenerate-message' &&
    (await isStoredTrailingUserTurn(userId, conversationId, lastMessage.content))
  if (!alreadyStored) {
    await db.insert(messages).values({
      conversationId,
      role: 'user',
      content: lastMessage.content,
    })
  }

  const history = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.createdAt))
    .limit(mode.historyLimit)

  // Text only, empty rows dropped, same-role turns joined, user turn first.
  const turns = toModelTurns(history.reverse())

  // The viewer's zone (tz cookie, UTC fallback) dates the context block and
  // sets the week getHabits/getWeekSchedule count in (#85).
  const timeZone = await getViewerTimeZone()
  const [stableSystem, contextBlock] = [mode.buildSystem(), await mode.buildContext(timeZone)]

  // Set by streamText's onError, which fires for every error part. A later
  // step's call that fails before any output ends the stream with an error
  // part and no finish part, so onEnd then sees the last good step's finish
  // reason (e.g. 'tool-calls'), not 'error'.
  let streamErrored = false
  // False from the start of each provider call until its finish part arrives
  // (onLanguageModelCallEnd fires only on that part). A call still unfinished
  // when the stream ends was cut off with no error (#352).
  let lastCallFinished = true
  const cutOff = (finishReason: string): boolean =>
    finishReason === INTERRUPTED_FINISH_REASON || !lastCallFinished
  // Text characters the current step has streamed; a finished step's count is
  // dropped before the SDK records it, so it is never charged twice (#354).
  let stepChars = 0
  // Steps the SDK has finished, as onStepEnd hands them over: the cancel path
  // gets no step list from the SDK, so it charges these.
  const completedSteps: CompletedStep[] = []
  // A turn ends through onEnd, onAbort or the response stream's cancel. The
  // SDK runs onEnd or onAbort, never both. A disconnect while the client has
  // stopped reading (backpressure, #358) takes the SDK's cancel path, where
  // neither runs, so the response stream's cancel settles it. One flag across
  // all three: a turn settles once, so nothing stores or charges it twice.
  let settled = false
  const settle = (): boolean => {
    if (settled) return false
    settled = true
    return true
  }
  // A settle guard logs what it caught by error name only, never the message,
  // plus an id where one helps (never user content). The log must not undo the
  // guard: a logger that throws here is swallowed, so the charge and the
  // expiry bump after it still run (#433, #460).
  const safeLogError = (
    message: string,
    err: unknown,
    ids: Readonly<Record<string, string>> = {},
  ): void => {
    try {
      logger.error({ errorName: errorName(err), ...ids }, message)
    } catch {
      // Nothing left to report to.
    }
  }
  // The two stream onError logs (#531): the error name plus, for the AI SDK's
  // APICallError only, its numeric status and retry flag, so overload,
  // rate-limit and auth failures can be told apart. An AI_RetryError (what a
  // call that failed after its retries throws) adds the same two from its last
  // error when that is an APICallError; an AI_StreamProviderError (a provider
  // error mid-stream) adds only its `type`, when it is a known one (#540).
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
        }
      } catch {
        // Unreadable fields: log the name alone.
      }
      logger.error({ errorName: errorName(err), ...fields }, message)
    } catch {
      // Nothing left to report to.
    }
  }
  // An info log on the settle path: a throw from it is logged by name and
  // cannot skip the charge or the expiry bump after it (#433, #460). Its
  // fields are built inside the guard too, so a value that cannot be read
  // (a step's usage, #523) costs only this log line.
  const safeLogInfo = (
    message: string,
    buildFields: () => Readonly<Record<string, unknown>>,
  ): void => {
    try {
      logger.info(buildFields(), message)
    } catch (err) {
      safeLogError(`Failed to log ${message}`, err)
    }
  }
  // Neither settle step throws: a failure, and a logger that throws while
  // reporting it, cannot skip what comes after (#460).
  const charge = async (total: number): Promise<void> => {
    try {
      await deductTokens(userId, total)
    } catch (err) {
      safeLogError('Failed to deduct tokens — user may have free usage', err, { userId })
    }
  }
  const bumpExpiry = async (): Promise<void> => {
    try {
      await bumpConversationExpiry(conversationId)
    } catch (err) {
      safeLogError('Failed to bump conversation expiry', err, { conversationId })
    }
  }
  // #390: the turn is already marked settled when its steps are weighed, so a
  // step whose usage cannot be weighed must not take the whole charge with it.
  // That step alone goes uncharged (an under-charge, never an over-charge) and
  // is logged by error name only; the rest of the turn is still charged.
  const weighStep = (step: CompletedStep, failureMessage: string): number => {
    try {
      return weighUsage(step.usage)
    } catch (err) {
      safeLogError(failureMessage, err)
      return 0
    }
  }
  // #433: the same for a finished turn. Its usage is the sum of its steps', so
  // when the total cannot be weighed the steps are weighed one by one instead:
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
  // #354: the user cancelled. Completed steps are charged their exact
  // weighted usage, except a refused or failed one (#275, #335), which is
  // only logged; the cut step has none, so its delivered text is charged
  // as output only, floor(chars / 4) tokens. No input is charged for it, so
  // this may under-charge but never over-charges. Nothing is stored. The
  // response is already cancelled, so a serverless function may freeze: the
  // work goes to after() as a promise, registered before any await.
  // `cancelled` marks the stream-cancel path (#358) in the usage log.
  const settleCancelledTurn = (
    steps: readonly CompletedStep[],
    { cancelled }: { readonly cancelled: boolean },
  ): void => {
    if (!settle()) return
    const cutStepChars = stepChars
    const cutStepOutputTokens = Math.floor(cutStepChars / CHARS_PER_ESTIMATED_TOKEN)
    const rawWeighted =
      steps
        .filter((step) => !unpaidFinish(step.finishReason))
        .reduce(
          (sum, step) =>
            sum + weighStep(step, 'Failed to weigh a cancelled step — step not charged'),
          0,
        ) +
      computeWeightedTokens({
        promptTokens: 0,
        completionTokens: cutStepOutputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })
    const total = Math.ceil(rawWeighted * tierConfig.multiplier)
    const settleAbort = async (): Promise<void> => {
      safeLogInfo('chat token usage', () => ({
        completedStepUsage: steps.map((step) => step.usage),
        weighted: total,
        tier: tierConfig.tier,
        mode: mode.name,
        refused: false,
        failed: false,
        aborted: true,
        cancelled,
        estimated: true,
        cutStepChars,
        cutStepOutputTokens,
      }))
      if (total > 0) await charge(total)
      await bumpExpiry()
    }
    // The work starts here, so it runs whether or not after() takes it; a
    // throw from after() costs only the freeze protection (#390). Nothing
    // holds the promise then, so its rejection is handled here (#433), before
    // anything else in this catch can throw. Every step of the work is
    // guarded, so no known fault rejects it (#523): this is a backstop.
    const work = settleAbort()
    try {
      after(work)
    } catch (err) {
      work.catch((workErr: unknown) => {
        safeLogError('Cancelled-turn settle failed', workErr)
      })
      safeLogError('Failed to register cancelled-turn settle with after()', err)
    }
  }
  const result = streamText({
    model: tierConfig.model,
    // The mode declares maxSteps; v7 expresses the step cap as a stop condition.
    stopWhen: isStepCount(mode.maxSteps),
    tools: pickTools(buildChatTools(userId, timeZone), mode.toolNames),
    // Stable cached prefix, then the volatile context block.
    instructions: buildChatInstructions(stableSystem, contextBlock),
    messages: turns,
    // A client disconnect is the request's own abort signal; it ends the turn
    // through onAbort, and only it does: no other abort signal is passed.
    abortSignal: req.signal,
    onChunk: ({ chunk }) => {
      if (chunk.type === 'text-delta') stepChars += chunk.text.length
    },
    onStepEnd: (step) => {
      completedSteps.push(step)
      stepChars = 0
    },
    onLanguageModelCallStart: () => {
      lastCallFinished = false
    },
    onLanguageModelCallEnd: () => {
      lastCallFinished = true
    },
    // By name only, through the guard (#524). The SDK swallows a throw from
    // this callback; the UI stream's onError below has no such catch.
    onError: ({ error }) => {
      streamErrored = true
      safeLogStreamError('streamText error', error)
    },
    // A disconnect while a read is pending (#354).
    onAbort: ({ steps }) => {
      settleCancelledTurn(steps, { cancelled: false })
    },
    onEnd: async ({ responseMessages, usage, finishReason }) => {
      if (!settle()) return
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
      const failed = finishReason === FAILED_FINISH_REASON || streamErrored || cutOff(finishReason)
      const unanswered = refused || failed
      // Persist assistant TEXT only. A proposeEvent turn yields a multi-part
      // response (assistant tool-call + tool-result + optional final text);
      // storing those blocks persists a dangling tool_use that breaks replay.
      // The approval card is UI-only and its outcome re-enters as the user's
      // [CONFIRMED]/[DENY] text, so the model needs none of the tool blocks.
      // responseMessages aggregates every step, so multi-step tool turns still
      // yield their final assistant text. A reply that cannot be read is not
      // stored, and cannot skip the charge or the bump (#460).
      const readAssistantText = (): string => {
        try {
          return responseMessages
            .filter((m) => m.role === 'assistant')
            .map((m) => extractText(m.content))
            .join('')
            .trim()
        } catch (err) {
          safeLogError('Failed to read the assistant reply — not stored', err)
          return ''
        }
      }
      const assistantText = readAssistantText()
      // Empty text (model only called the tool and said nothing) → skip the
      // insert; the [CONFIRMED]/[DENY] user message carries continuity.
      if (assistantText && !unanswered) {
        try {
          await db.insert(messages).values({
            conversationId,
            role: 'assistant',
            content: assistantText,
          })
        } catch (err) {
          // By name only: a failed write's error can carry the reply text.
          safeLogError('Failed to persist assistant message', err, { conversationId })
        }
      }

      if (usage) {
        // v7 aggregates usage across ALL steps. Cache weighting × tier
        // multiplier is ceiled exactly once so the two weightings share a
        // single rounding step.
        const weight = weighFinishedTurn(usage)
        const total = Math.ceil(weight.raw * tierConfig.multiplier)
        safeLogInfo('chat token usage', () => ({
          usage,
          weighted: total,
          tier: tierConfig.tier,
          mode: mode.name,
          refused,
          failed,
          ...(weight.fromSteps && { weighedFrom: WEIGHED_FROM_STEPS }),
        }))
        if (!unanswered) await charge(total)
      }

      await bumpExpiry()
    },
  })

  const toClient: CancellableTransformer = {
    // A cut-off turn ends with a plain finish part, which useChat would show
    // as a complete answer; an error part ahead of it makes the client drop
    // the partial reply and offer Retry, as the server stores none of it.
    transform(part, controller) {
      if (part.type === 'finish' && cutOff(part.finishReason)) {
        controller.enqueue({ type: 'error', error: new Error('chat stream cut off') })
      }
      controller.enqueue(part)
    },
    // The client left while the stream was backed up (#358): no read was
    // pending, so the SDK cancelled without onAbort or onEnd.
    cancel() {
      settleCancelledTurn(completedSteps, { cancelled: true })
    },
  }
  return createUIMessageStreamResponse({
    stream: toUIMessageStream({
      stream: result.stream.pipeThrough(new TransformStream<StreamPart, StreamPart>(toClient)),
      // The error is logged here by name only, through the guard (#524); the
      // browser gets only a fixed plain line.
      onError: (error) => {
        safeLogStreamError('chat stream error', error)
        return CHAT_STREAM_ERROR_MESSAGE
      },
    }),
  })
}
