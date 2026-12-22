// cybond-specs#52: why Confirm on Cy's action card made no change, as a code
// the server answers (src/server/chat-action-writes.ts) and the card turns
// into its own short line. No text from a write or a validator ever reaches
// the card. Client-safe: no server imports.

/** The most action cards one "Confirm all" sends (cybond-specs#50). */
export const MAX_BULK_ACTIONS = 20

/** Why a confirmed action card changed nothing. */
export type ChatActionRefusal = 'missing' | 'fixed' | 'changed' | 'goal' | 'failed'

/** What the card says for each refusal. */
export const ACTION_REFUSAL_LINES: Readonly<Record<ChatActionRefusal, string>> = Object.freeze({
  missing: "That event isn't on your calendar any more. Ask Cy again.",
  fixed: "That event is fixed, so Cy can't change it. You can in the app.",
  changed: 'That event changed after Cy proposed this, so nothing was changed. Ask Cy again.',
  goal: "That event marks a goal as done, so Cy can't change it here.",
  failed: "Couldn't make the change. Try again.",
})

/** The card's line for a refusal code; anything else gets the plain failure line. */
export function actionRefusalLine(code: unknown): string {
  return typeof code === 'string' && Object.hasOwn(ACTION_REFUSAL_LINES, code)
    ? ACTION_REFUSAL_LINES[code as ChatActionRefusal]
    : ACTION_REFUSAL_LINES.failed
}
