import { REFUSED_FINISH_REASON } from '@/lib/chat/finish-reason'
import { CAPPED_FINISH_REASON, createTurnTally } from '@/lib/chat/turn-ending'
import { ProviderStreamCutError } from '@/server/chat-provider-stream'
import { FAILED_FINISH_REASON, safeLogError } from '@/server/chat-settle'
import {
  INTERRUPTED_FINISH_REASON,
  type RunningTurn,
  type StreamPart,
} from '@/server/chat-turn-run'

// How a reader of a running turn learns that it ended, and how: one rule for
// the website's stream and for `readTurnEvents`, which a caller with a stream
// of its own reads.

/**
 * How a turn ended for its reader. `done` and `stopped_early` (it wrote to the
 * calendar, then stopped) are stored and charged; the others are neither.
 */
export type TurnEnd = 'done' | 'stopped_early' | 'refused' | 'cut_off' | 'failed'

/** The part that ended a turn, and how it ended it. */
export interface TurnEndSeen {
  readonly how: TurnEnd
  /**
   * `finish`: the model's own last part. `interrupted` and `deadline`: the turn
   * was cut. `unanswered`: it finished with nothing for the person. `capped`:
   * the same, its last step cut by the output cap. `error`: an error part.
   * After every cause but `finish` a Retry may follow; after `capped` it would
   * be cut again.
   */
  readonly cause: 'finish' | 'interrupted' | 'unanswered' | 'capped' | 'deadline' | 'error'
}

export interface TurnWatch {
  /**
   * Takes the turn's next part, in stream order: how that part ends the turn,
   * or null when it does not. An end a Retry may follow is told only once the
   * turn has freed its lock (#883), or its bounded wait ran out (#898).
   */
  readonly see: (part: StreamPart) => Promise<TurnEndSeen | null>
  /** Whether the parts seen so far wrote to the calendar and then stopped. */
  readonly stoppedEarly: () => boolean
}

/** Watches one reader's parts of `turn` for its end. */
export function watchTurn(turn: RunningTurn): TurnWatch {
  // What this reader has seen of the turn (cybond-specs#60): what its last
  // step said, and what the turn drew and wrote, read as the settle reads its
  // steps; and any error part. A turn whose last step was cut by the cap, said
  // nothing or only called tools with nothing shown in the whole turn, with no
  // card and no write, gave the person nothing, and its settle charges and
  // stores none of it. One that wrote stopped early.
  const tally = createTurnTally()
  let sawError = false
  const finishedUnanswered = (finishReason: string): boolean =>
    finishReason !== REFUSED_FINISH_REASON &&
    finishReason !== FAILED_FINISH_REASON &&
    !sawError &&
    tally.ending() === 'failed'
  const stoppedEarly = (): boolean => tally.ending() === 'stopped-early'
  const finishedAs = (finishReason: string): TurnEnd => {
    if (finishReason === REFUSED_FINISH_REASON) return 'refused'
    if (finishReason === FAILED_FINISH_REASON) return 'failed'
    return stoppedEarly() ? 'stopped_early' : 'done'
  }
  const endOf = (part: StreamPart): TurnEndSeen | null => {
    switch (part.type) {
      case 'finish':
        if (part.finishReason === INTERRUPTED_FINISH_REASON)
          return { how: 'cut_off', cause: 'interrupted' }
        if (finishedUnanswered(part.finishReason)) {
          const capped = part.finishReason === CAPPED_FINISH_REASON
          return { how: 'failed', cause: capped ? 'capped' : 'unanswered' }
        }
        return { how: finishedAs(part.finishReason), cause: 'finish' }
      case 'abort':
        return { how: 'cut_off', cause: 'deadline' }
      case 'error':
        sawError = true
        return {
          how: part.error instanceof ProviderStreamCutError ? 'cut_off' : 'failed',
          cause: 'error',
        }
      default:
        return null
    }
  }
  const see = async (part: StreamPart): Promise<TurnEndSeen | null> => {
    tally.see(part)
    const end = endOf(part)
    if (end !== null && end.cause !== 'finish') await turn.endedOrWaitOver()
    return end
  }
  return { see, stoppedEarly }
}

/** What a turn does, for a caller that writes its own stream. */
export type TurnEvent =
  /** More of the reply. */
  | { readonly type: 'text'; readonly text: string }
  /** A tool answered; some answers are a card to draw. */
  | {
      readonly type: 'tool'
      readonly toolCallId: string
      readonly toolName: string
      readonly input: unknown
      readonly output: unknown
    }
  /** The last event, once. */
  | { readonly type: 'end'; readonly how: TurnEnd }

/**
 * The events of `turn`, from its first on, with exactly one `end`, the last:
 * the first part that ends the turn decides it, and a stream that closes or
 * errors with none failed. It is told once the turn has settled, so a read that
 * follows it finds what was stored; a settle that outlasts the bounded wait
 * (`ERROR_PART_WAIT_MS`) is not waited for. A reader that stops reading never
 * stops the turn.
 */
export function readTurnEvents(turn: RunningTurn): ReadableStream<TurnEvent> {
  const watch = watchTurn(turn)
  const parts = turn.read().getReader()
  const readFailed = async (error: unknown): Promise<TurnEvent> => {
    safeLogError('Failed to read a chat turn', error)
    await turn.endedOrWaitOver()
    return { type: 'end', how: 'failed' }
  }
  /** What the next part tells the reader, or null for nothing. */
  const next = async (): Promise<TurnEvent | null> => {
    const { done, value: part } = await parts.read()
    if (done) return { type: 'end', how: 'failed' }
    const end = await watch.see(part)
    if (end !== null) {
      if (end.cause === 'finish') await turn.endedOrWaitOver()
      return { type: 'end', how: end.how }
    }
    if (part.type === 'text-delta') return { type: 'text', text: part.text }
    if (part.type !== 'tool-result') return null
    const { toolCallId, toolName, input, output } = part
    return { type: 'tool', toolCallId, toolName, input, output }
  }
  const leave = (): Promise<void> => parts.cancel().catch(() => undefined)
  return new ReadableStream<TurnEvent>({
    async pull(controller) {
      let event: TurnEvent | null = null
      while (event === null) event = await next().catch(readFailed)
      controller.enqueue(event)
      if (event.type !== 'end') return
      controller.close()
      void leave()
    },
    cancel: leave,
  })
}
