// The chat route's settle helpers and its cancelled-turn settle (#530), moved
// out of src/app/api/chat/route.ts so they are counted in coverage and can be
// driven directly. Plain server-only, never 'use server' and never
// client-reachable: the chat route is its one importer
// (tests/unit/server/chat-settle.test.ts holds that).
import { after } from 'next/server'
import type { LanguageModelUsage } from 'ai'
import type { ModelTierConfig } from '@/lib/chat/model-tiers'
import { computeWeightedTokens } from '@/lib/chat/token-weights'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'

// The AI SDK's finish reason for an Anthropic `refusal` stop reason.
export const REFUSED_FINISH_REASON = 'content-filter'
// The AI SDK's finish reason for a step whose provider stream errored, which
// may come after part of a reply has streamed.
export const FAILED_FINISH_REASON = 'error'
/**
 * The longest a streamed error part waits for its turn to end and free the
 * lock (#883) before it is sent anyway (#898). A turn ends within a few writes
 * of its error, so only a turn whose end hangs reaches this; its Retry then
 * meets the lock's 409, rather than the stream hanging to the function's limit.
 */
export const ERROR_PART_WAIT_MS = 10_000
// The cut step of a cancelled turn has no usage; its delivered text is
// weighed as output at about this many characters per token, rounded down
// (for the log only: a cancelled turn is never charged, #894).
const CHARS_PER_ESTIMATED_TOKEN = 4
// A refused or failed step is a reply the user never got: never charged, and not
// weighed in the logged cost of a cancelled turn (which is never charged).
const unpaidFinish = (finishReason: string): boolean =>
  finishReason === REFUSED_FINISH_REASON || finishReason === FAILED_FINISH_REASON

// What a completed step carries: weighStep reads it to charge a finished turn and to
// weigh a cancelled turn's logged cost (settleCancelledTurn never charges).
export interface CompletedStep {
  readonly usage: LanguageModelUsage
  readonly finishReason: string
}

// Cache weighting only; the caller applies the tier multiplier and the single
// Math.ceil. v7 usage carries the cache-class split in inputTokenDetails;
// noCacheTokens is the net-of-cache input (mirrors the old promptTokens).
export function weighUsage(usage: LanguageModelUsage): number {
  return computeWeightedTokens({
    promptTokens: usage.inputTokenDetails.noCacheTokens ?? 0,
    completionTokens: usage.outputTokens ?? 0,
    cacheReadTokens: usage.inputTokenDetails.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens ?? 0,
  })
}

// A settle guard logs what it caught by error name only, never the message,
// plus an id where one helps (never user content). The log must not undo the
// guard: a logger that throws here is swallowed, so the charge and the
// expiry bump after it still run (#433, #460).
export function safeLogError(
  message: string,
  err: unknown,
  ids: Readonly<Record<string, string>> = {},
): void {
  try {
    logger.error({ errorName: errorName(unwrapQueryError(err)), ...ids }, message)
  } catch {
    // Nothing left to report to.
  }
}

// An info log on the settle path: a throw from it is logged by name and
// cannot skip the charge or the expiry bump after it (#433, #460). Its
// fields are built inside the guard too, so a value that cannot be read
// (a step's usage, #523) costs only this log line.
export function safeLogInfo(
  message: string,
  buildFields: () => Readonly<Record<string, unknown>>,
): void {
  try {
    logger.info(buildFields(), message)
  } catch (err) {
    safeLogError(`Failed to log ${message}`, err)
  }
}

// #390: the turn is already marked settled when its steps are weighed, so a
// step whose usage cannot be weighed must not take the whole charge with it.
// That step alone goes uncharged (an under-charge, never an over-charge) and
// is logged by error name only; the rest of the turn is still charged.
export function weighStep(step: CompletedStep, failureMessage: string): number {
  try {
    return weighUsage(step.usage)
  } catch (err) {
    safeLogError(failureMessage, err)
    return 0
  }
}

// #530: a cancelled turn's completed steps' finish reasons, each read once,
// or null when any cannot be read. That read runs after the turn is marked
// settled, so it is guarded: the turn then weighs nothing (the cut step's
// text included), logged by error name only. The marker, the usage log and
// the expiry bump still run. A cancelled turn is never charged (#894), so
// its weight is the logged cost only. The usage log records these reasons
// (#360), so a refused or failed step, which is not weighed, shows there.
function readFinishReasons(steps: readonly CompletedStep[]): readonly string[] | null {
  try {
    return steps.map((step) => step.finishReason)
  } catch (err) {
    safeLogError("Failed to read a cancelled step's finish reason — turn not charged", err)
    return null
  }
}

// The info log of a charged turn left uncharged because no reply row stored.
export const NOT_CHARGED_NO_ROW = 'chat turn not charged: no reply row stored'

// What the route hands the cancelled-turn settle: its own settle flag and
// steps, the guarded cut-off marker store, and the expiry bump it shares
// with onEnd.
export interface CancelledTurn {
  // Marks the turn settled; false when onEnd or onAbort already did.
  readonly settle: () => boolean
  // Text characters the cut step had streamed when the turn was cancelled.
  readonly cutStepChars: number
  readonly tier: ModelTierConfig['tier']
  readonly multiplier: number
  readonly modeName: string
  // Stores the turn's cut-off marker row. Never throws.
  readonly storeCutOff: () => Promise<void>
  readonly bumpExpiry: () => Promise<void>
}

// #354: a turn cut short. Since #48 only the route's turn deadline cuts one
// short; a client that leaves does not. #894 ruling: such a turn is never
// charged. It stores a cut-off marker row (src/lib/chat/cut-off.ts), which a
// reload shows as "Cy was cut off" under the question, and its Retry runs the
// turn again, charged normally. Nothing is charged, so no retry or second tab
// can double-charge or double-refund it. The usage is still weighed and
// logged as what the turn cost (charged: false): completed steps at their
// exact weighted usage, except a refused or failed one (#275, #335), and the
// cut step, which has no usage, as floor(chars / 4) output tokens. The
// marker is stored before the bump ends the turn, so the client's error part,
// sent once the turn has ended, never beats it. The client may be gone, so a
// serverless function may freeze: the work goes to after() as a promise,
// registered before any await.
export function settleCancelledTurn(steps: readonly CompletedStep[], turn: CancelledTurn): void {
  if (!turn.settle()) return
  const { cutStepChars } = turn
  const cutStepOutputTokens = Math.floor(cutStepChars / CHARS_PER_ESTIMATED_TOKEN)
  const finishReasons = readFinishReasons(steps)
  const rawWeighted =
    finishReasons === null
      ? 0
      : steps.reduce(
          (sum, step, index) =>
            unpaidFinish(finishReasons[index]!)
              ? sum
              : sum + weighStep(step, 'Failed to weigh a cancelled step — step not charged'),
          0,
        ) +
        computeWeightedTokens({
          promptTokens: 0,
          completionTokens: cutStepOutputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        })
  const total = Math.ceil(rawWeighted * turn.multiplier)
  const settleAbort = async (): Promise<void> => {
    safeLogInfo('chat token usage', () => ({
      completedStepUsage: steps.map((step) => step.usage),
      completedStepFinishReasons: finishReasons,
      weighted: total,
      charged: false,
      tier: turn.tier,
      mode: turn.modeName,
      aborted: true,
      estimated: true,
      cutStepChars,
      cutStepOutputTokens,
    }))
    await turn.storeCutOff()
    await turn.bumpExpiry()
  }
  // The work starts here, so it runs whether or not after() takes it; a
  // throw from after() costs only the freeze protection (#390). Nothing
  // holds the promise then, so its rejection is handled here (#433), before
  // anything else in this catch can throw. The route's marker store and bump
  // are guarded, so no known fault rejects it (#523): this is a backstop, driven
  // in tests/unit/server/chat-settle.test.ts by a store or bump that rejects.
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
