import type { JSONValue } from 'ai'

/**
 * What a proposing tool answers on a Retry when the change it was asked for is
 * already saved. It keeps the `{ error }` shape, so no card is drawn; the flag
 * has the model read it as done, never as a failure (`alreadyDoneForModel`).
 * The model gets its next step unless a card drawn in the same step ends the
 * turn (`stopAfterProposal`).
 */
export interface AlreadyDone {
  readonly error: string
  readonly alreadyDone: true
}

export function alreadyDone(text: string): AlreadyDone {
  return { error: text, alreadyDone: true }
}

export function isAlreadyDone(output: unknown): output is AlreadyDone {
  return typeof output === 'object' && output !== null && 'alreadyDone' in output
}

/** What the model reads of an already-done answer; null for any other output. */
export function alreadyDoneForModel(output: unknown): JSONValue | null {
  return isAlreadyDone(output) ? { alreadyDone: output.error } : null
}
