// cybond-specs#60: how a finished chat turn ended. A turn whose LAST step was
// cut by the output cap (finish 'length') or said nothing gave the person no
// answer, whatever its earlier steps said or read: it is failed, so it is not
// stored or charged and the browser offers Retry. A turn whose last step only
// called tools, all of them back with nothing drawn (it stopped at its step
// limit), failed too, unless an earlier step said something. Two things keep
// such a turn answered. A card drawn in the turn is an answer. A calendar
// write is work done that a Retry would do twice, so the turn stays charged
// and the browser shows that Cy stopped early. Client-safe, no server imports:
// the route and the chat panel share it.
import { isToolError, rendersToolResult } from '@/components/chat/drawn-tool-results'

/** How a finished turn ended. */
export type TurnEnding = 'answered' | 'failed' | 'stopped-early'

/** The chat tools that write to the calendar; every other tool reads or proposes. */
const CALENDAR_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'createEvent',
  'createEvents',
  'updateEvent',
  'deleteEvent',
])

/** The finish reason of a step the output cap cut. */
export const CAPPED_FINISH_REASON = 'length'

/** The fields this reads of a stream part or a step's content part. */
export interface TurnPart {
  readonly type: string
  readonly text?: unknown
  readonly toolName?: unknown
  readonly output?: unknown
  readonly finishReason?: unknown
  readonly toolCallId?: unknown
  /** Set on a tool call the SDK could not run: bad input, or a tool outside the active set. */
  readonly invalid?: unknown
}

/** One finished step, as the SDK hands it to onEnd. */
export interface TurnStep {
  readonly finishReason: unknown
  readonly content: readonly TurnPart[]
}

export interface TurnTally {
  /** Takes the turn's next part, in stream order. */
  readonly see: (part: TurnPart) => void
  /** How the turn ended, from the parts seen so far. */
  readonly ending: () => TurnEnding
}

const isWriteTool = (toolName: unknown): boolean =>
  typeof toolName === 'string' && CALENDAR_WRITE_TOOL_NAMES.has(toolName)

/** A tally of a turn's parts: what its last step said, and what the turn drew and wrote. */
export function createTurnTally(): TurnTally {
  // The last step said something, or drew a card.
  let lastStepSaid = false
  let lastStepCalled = false
  // Calls of the last step with no result yet: their answer is still to come.
  const openCalls = new Set<unknown>()
  let turnSaid = false
  let lastFinish: unknown
  let drewCard = false
  let wrote = false
  // Calls the SDK never ran; their tool-error part is not a write.
  const neverRan = new Set<unknown>()
  const see = (part: TurnPart): void => {
    switch (part.type) {
      case 'start-step':
        lastStepSaid = false
        lastStepCalled = false
        openCalls.clear()
        break
      case 'text':
      case 'text-delta':
        if (typeof part.text === 'string' && part.text.trim() !== '') {
          lastStepSaid = true
          turnSaid = true
        }
        break
      case 'tool-call':
        lastStepCalled = true
        openCalls.add(part.toolCallId)
        if (part.invalid === true) neverRan.add(part.toolCallId)
        break
      case 'tool-result':
        openCalls.delete(part.toolCallId)
        if (rendersToolResult(String(part.toolName), part.output)) {
          drewCard = true
          lastStepSaid = true
        }
        // A write tool's refusal (`{ error }`) wrote nothing.
        wrote ||= isWriteTool(part.toolName) && !isToolError(part.output)
        break
      case 'tool-error':
        openCalls.delete(part.toolCallId)
        // A write tool that threw may have written before it did; a call the
        // SDK rejected before running it (invalid input, inactive tool) did not.
        wrote ||= isWriteTool(part.toolName) && !neverRan.has(part.toolCallId)
        break
      case 'finish-step':
      case 'finish':
        lastFinish = part.finishReason
        break
    }
  }
  const ending = (): TurnEnding => {
    const capped = lastFinish === CAPPED_FINISH_REASON
    if (!capped && (lastStepSaid || openCalls.size > 0)) return 'answered'
    if (wrote) return 'stopped-early'
    const saidBeforeItsCalls = !capped && lastStepCalled && turnSaid
    return drewCard || saidBeforeItsCalls ? 'answered' : 'failed'
  }
  return { see, ending }
}

/** How a finished turn ended, from its steps. */
export function stepsEnding(steps: readonly TurnStep[]): TurnEnding {
  const tally = createTurnTally()
  for (const step of steps) {
    tally.see({ type: 'start-step' })
    for (const part of step.content) tally.see(part)
    tally.see({ type: 'finish-step', finishReason: step.finishReason })
  }
  return tally.ending()
}

/** What a stopped-early turn shows under its reply: plain text from our own code. */
export const STOPPED_EARLY_NOTE = 'Cy stopped early.'

/** A stopped-early turn's UIMessage metadata, sent on its finish part. */
export interface StoppedEarlyMetadata {
  readonly stoppedEarly: true
}

export const STOPPED_EARLY_METADATA: StoppedEarlyMetadata = { stoppedEarly: true }

/** Whether a chat message is a turn that stopped early after a calendar write. */
export function isStoppedEarlyMessage(message: { readonly metadata?: unknown }): boolean {
  const { metadata } = message
  return typeof metadata === 'object' && metadata !== null && 'stoppedEarly' in metadata
    ? metadata.stoppedEarly === true
    : false
}
