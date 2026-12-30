// What a person reads when the server refused a change of the calendar.

export type RefusedAction = 'create' | 'edit' | 'delete' | 'preview'

type Text = string | Readonly<Record<RefusedAction, string>>

const GENERAL: Readonly<Record<RefusedAction, string>> = {
  create: 'The event was not saved.',
  edit: 'The change was not saved.',
  delete: 'The event was not deleted.',
  preview: 'The series could not be looked up.',
}

const NOT_CHANGED = 'so it was not changed.'
const NOT_DELETED = 'so it was not deleted.'

const TEXTS = new Map<string, Text>([
  ['not_found', 'This event is not there any more.'],
  ['already_exists', 'This event was already saved.'],
  ['not_saved', 'The event could not be saved. Please try again.'],
  ['invalid_request', 'The server did not accept this, so nothing was changed.'],
  ['payload_too_large', 'There is too much text here to send. Please shorten it.'],
  ['event_changed', 'This event was changed somewhere else in the meantime.'],
  [
    'event_fixed',
    {
      create: `This event is fixed, ${NOT_CHANGED}`,
      edit: `This event is fixed, ${NOT_CHANGED}`,
      delete: `This event is fixed, ${NOT_DELETED}`,
      preview: `This event is fixed, ${NOT_DELETED}`,
    },
  ],
  ['no_start_time', "This event has no start time, so it can't be moved here."],
  ['not_in_series', 'This event is not part of a series any more.'],
  ['series_has_fixed', 'Some events of this series are fixed, so nothing was moved.'],
  ['series_merged', 'This series was joined with another one. Change it on the website.'],
  [
    'series_repeats_by_date',
    'This series repeats on a date of the month, so it can only move to another time of the day.',
  ],
  [
    'series_days_differ',
    'This series has different times on different days. Change its times on the website.',
  ],
  ['series_past_midnight', 'This would push an event of the series past midnight.'],
])

/** One plain sentence. A code this version does not know, or none, gets a general one. */
export function refusalText(code: string | undefined, action: RefusedAction): string {
  const text = code === undefined ? undefined : TEXTS.get(code)
  if (text === undefined) return GENERAL[action]
  return typeof text === 'string' ? text : text[action]
}
