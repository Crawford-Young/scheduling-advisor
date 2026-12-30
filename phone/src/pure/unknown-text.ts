// What a person reads when nobody can tell whether a change of the calendar was saved.

import type { RefusedAction } from './refusal-text'

/** Why there was no answer, by the kinds of `data/source.ts`. */
const CAUSES = new Map<string, string>([
  ['offline', 'There is no connection'],
  ['rate_limited', 'That was a lot at once'],
  ['unauthorized', 'You are signed out'],
])
const NO_ANSWER = 'Cybond did not answer'

const OUTCOMES: Readonly<Record<RefusedAction, string>> = {
  create: 'the event may not be saved. What you entered is still here.',
  edit: 'the change may not be saved. What you entered is still here.',
  delete: 'the event may still be there.',
  preview: 'the series could not be looked up. Nothing was deleted.',
}

/** Goes with a "Try again", which is safe: the same request again changes nothing twice. */
export function unknownText(kind: string, action: RefusedAction): string {
  const text = `${CAUSES.get(kind) ?? NO_ANSWER}, so ${OUTCOMES[action]}`
  return kind === 'rate_limited' ? `${text} Wait a moment.` : text
}
