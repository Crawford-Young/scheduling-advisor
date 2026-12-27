// What an edit changed of a row's own words, colour and reminder. Pure and
// client-safe. The calendar's edit form and the Events page share it, so an
// edit sends the same fields from both.
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'

/** The words, colour and reminder a form submits, and a stored row holds. */
export interface TextFields {
  readonly title: string
  readonly description?: string | null
  readonly location?: string | null
  readonly color?: string | null
  readonly remindMinutesBefore?: RemindMinutesBefore | null
}

type Writable<T> = { -readonly [K in keyof T]: T[K] }

/** As the form hands an untouched text back: trimmed, an empty one as null. */
function words(text: string | null | undefined): string | null {
  return text?.trim() || null
}

/** As the form hands an untouched colour back: none and the default one as null. */
function swatch(color: string | null | undefined): string | null {
  return color === 'default' ? null : color || null
}

/**
 * The fields the person changed, each measured against `opening`, the stored row
 * as the form opened over it, never the row as it stands now: one saved
 * elsewhere since then is not theirs to send. A cleared one goes as null. A
 * title stored past the cap (#423) is never sent back untouched, and the
 * reminder goes only when the form showed Remind me. Without an `opening` (a
 * chip still saving when the form opened) there is nothing to measure against,
 * so every field goes.
 */
export function changedText(
  values: TextFields,
  opening: TextFields | undefined,
): Partial<TextFields> {
  const changed: Partial<Writable<TextFields>> = {}
  if (values.title !== opening?.title) changed.title = values.title
  const description = words(values.description)
  if (!opening || description !== words(opening.description)) changed.description = description
  const location = words(values.location)
  if (!opening || location !== words(opening.location)) changed.location = location
  const color = swatch(values.color)
  if (!opening || color !== swatch(opening.color)) changed.color = color
  const reminder = values.remindMinutesBefore
  const stored = opening && (opening.remindMinutesBefore ?? null)
  if (reminder !== undefined && reminder !== stored) changed.remindMinutesBefore = reminder
  return changed
}
