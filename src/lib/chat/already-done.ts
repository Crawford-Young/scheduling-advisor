import type { JSONValue } from 'ai'

/**
 * What a proposing tool answers on a Retry when the change it was asked for is
 * already saved. It keeps the `{ error }` shape, so no card is drawn; the flag
 * has the model read it as done, never as a failure (`alreadyDoneForModel`).
 * The model gets its next step unless a card drawn in the same step ends the
 * turn (`stopAfterProposal`). `unsure` marks an answer that may be wrong (a
 * delete of a ref nothing has): the model always gets a step to say so.
 */
export interface AlreadyDone {
  readonly error: string
  readonly alreadyDone: true
  readonly unsure?: true
}

export function alreadyDone(text: string): AlreadyDone {
  return { error: text, alreadyDone: true }
}

/** An answer for a change that only looks already made: the person must hear about it. */
export function maybeDone(text: string): AlreadyDone {
  return { ...alreadyDone(text), unsure: true }
}

export function isAlreadyDone(output: unknown): output is AlreadyDone {
  return typeof output === 'object' && output !== null && 'alreadyDone' in output
}

/** Whether an answer needs no word from the model: the change is saved for certain. */
export function isSettled(output: unknown): boolean {
  return isAlreadyDone(output) && output.unsure !== true
}

/** What the model reads of an already-done answer; null for any other output. */
export function alreadyDoneForModel(output: unknown): JSONValue | null {
  return isAlreadyDone(output) ? { alreadyDone: output.error } : null
}
