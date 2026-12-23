import type { JSONValue } from 'ai'

/**
 * What a proposing tool answers on a Retry when the change it was asked for is
 * already saved. It keeps the `{ error }` shape, so no card is drawn and the
 * model gets its next step; the flag has the model read it as done, never as a
 * failure (`alreadyDoneForModel`).
 */
export interface AlreadyDone {
  readonly error: string
  readonly alreadyDone: true
}

export function alreadyDone(text: string): AlreadyDone {
  return { error: text, alreadyDone: true }
}

/** What the model reads of an already-done answer; null for any other output. */
export function alreadyDoneForModel(output: unknown): JSONValue | null {
  if (typeof output !== 'object' || output === null || !('alreadyDone' in output)) return null
  return { alreadyDone: (output as AlreadyDone).error }
}
