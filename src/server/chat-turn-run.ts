import { randomUUID } from 'node:crypto'
import type { AnthropicLanguageModelOptions } from '@ai-sdk/anthropic'
import {
  isStepCount,
  streamText,
  type LanguageModelUsage,
  type StreamTextEndEvent,
  type TextStreamPart,
  type ToolSet,
} from 'ai'
import { after } from 'next/server'
import { db } from '@/db'
import { messages } from '@/db/schema'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import { REFUSED_FINISH_REASON } from '@/lib/chat/finish-reason'
import { extractText } from '@/lib/chat/message-content'
import type { ModelTierConfig } from '@/lib/chat/model-tiers'
import { proposalTrace, stopAfterProposal } from '@/lib/chat/proposal-stop'
import { turnDeadlineMs } from '@/lib/chat/reply-pending'
import { withNewestToolResultBreakpoint } from '@/lib/chat/request-parts'
import { stopAfterCappedStep } from '@/lib/chat/step-cap'
import { stepsEnding } from '@/lib/chat/turn-ending'
import { ProviderStreamCutError, withCutStreamsEnded } from '@/server/chat-provider-stream'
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
import { safeLogStreamError } from '@/server/chat-stream-log'
import type { TurnInputs } from '@/server/chat-turn-inputs'
import { storeChargedReply } from '@/server/queries/tokens'

// The model call of a chat turn and its settle (src/server/chat-turn.ts): the
// turn runs to its end, stored and charged once, whether or not anyone reads it.

export type StreamPart = TextStreamPart<ToolSet>
// The provider's finish reason for a reply cut off with no error.
export const INTERRUPTED_FINISH_REASON = 'interrupted'
// #894 owner ruling, "cap reply length": the output cap of each provider call
// (one per step; adaptive thinking counts toward it). A scheduling reply runs
// a few hundred tokens; the cap is sized for a large bulk request, many cards
// in one step. A step that hits it finishes 'length', which ends the turn: the
// SDK runs none of its tool calls, and stopAfterCappedStep keeps a call it
// rejected there (bad or cut-off input) from feeding another step.
// cybond-specs#60: such a turn is failed and uncharged, whatever its earlier
// steps said, unless it drew a card (answered) or wrote to the calendar
// (charged, and Cy stopped early): see `turnEnding` below. The cap does not
// bound a turn's time: the deadline does (CHAT_TURN_DEADLINE_MS), and a turn
// it cuts stores its own row.
const MAX_OUTPUT_TOKENS_PER_STEP = 16_000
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
// The info log of a reader told of the end, by an error part or by an `end`
// event, before the turn had ended (#898).
const TOLD_BEFORE_TURN_ENDED = 'chat turn end told before the turn had ended'
// What an error part's wait answers when ERROR_PART_WAIT_MS ran out first (#898).
const WAIT_OVER = Symbol('error part wait over')

// A finished turn's reply as the person got it: its text, and whether any
// step called a tool (a card, a chart, or work done).
interface TurnReply {
  readonly text: string
  readonly calledTool: boolean
}

/** What the model call of an admitted turn needs. */
export interface TurnRun {
  readonly userId: string
  readonly conversationId: string
  readonly tierConfig: ModelTierConfig
  readonly modeName: string
  readonly maxSteps: number
  readonly inputs: TurnInputs
  readonly requestStartedAt: number
  /** Bumps the conversation, frees the turn lock, then resolves `turnEnded`. Never throws. */
  readonly endTurn: () => Promise<void>
  readonly turnEnded: Promise<void>
}

/** A turn that is running. It goes on without a reader. */
export interface RunningTurn {
  /** The turn's parts from the first on, for one more reader. */
  readonly read: () => ReadableStream<StreamPart>
  /** Resolves once the turn has settled and freed its lock, or its bounded wait ran out. */
  readonly endedOrWaitOver: () => Promise<void>
}

/** Starts the model call of an admitted turn. A throw settles nothing: the caller ends the turn. */
export function startTurnRun({
  userId,
  conversationId,
  tierConfig,
  modeName,
  maxSteps,
  inputs,
  requestStartedAt,
  endTurn,
  turnEnded,
}: TurnRun): RunningTurn {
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
      modeName,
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
        mode: modeName,
        finishReason,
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
  const result = streamText({
    model: withCutStreamsEnded(tierConfig.model),
    // The mode declares maxSteps; v7 expresses the step cap as a stop condition.
    // cybond-specs#52: a drawn proposal card is the turn's answer.
    stopWhen: [isStepCount(maxSteps), stopAfterProposal, stopAfterCappedStep],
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

  // The wait of a reader's last part (#883): the turn's end, or ERROR_PART_WAIT_MS,
  // whichever comes first (#898). The timer is cleared once either does.
  const turnEndedOrWaitOver = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const waitOver = new Promise<typeof WAIT_OVER>((resolve) => {
      timer = setTimeout(() => resolve(WAIT_OVER), ERROR_PART_WAIT_MS)
    })
    try {
      if ((await Promise.race([turnEnded, waitOver])) === WAIT_OVER) {
        safeLogInfo(TOLD_BEFORE_TURN_ENDED, () => ({ conversationId }))
      }
    } finally {
      clearTimeout(timer)
    }
  }
  return { read: () => result.stream, endedOrWaitOver: turnEndedOrWaitOver }
}
