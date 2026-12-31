// A create form saved again whose event is stored otherwise than the form shows:
// the answer, and the words the person reads. Pure and client-safe.
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import { timeWords } from '@/lib/time-changed'
import { DETAIL_SHARING_OPTIONS, VISIBILITY_OPTIONS } from '@/lib/visibility-options'

export const ALREADY_SAVED =
  'This event is already saved, and this form can’t change it. You can change it on the calendar.'

/** The form's fields as they are stored. */
export interface StoredFields {
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly location: string | null
  readonly description: string | null
  readonly color: string | null
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly fixed: boolean
  readonly tracked: boolean
  readonly weeklyTarget: number | null
  readonly details: readonly DetailBlock[]
  readonly remindMinutesBefore: number | null
}

/** Nothing was written: the event as stored, and the fields the form has otherwise. */
export interface AlreadySaved {
  readonly error: typeof ALREADY_SAVED
  readonly stored: StoredFields
  readonly differing: readonly string[]
}

export function isAlreadySaved(result: object): result is AlreadySaved {
  return (result as Partial<AlreadySaved>).error === ALREADY_SAVED
}

const MAX_WORDS_LENGTH = 60

function textWords(value: string | number | null): string {
  const text = String(value ?? '').trim()
  if (text === '') return 'none'
  return text.length > MAX_WORDS_LENGTH ? `${text.slice(0, MAX_WORDS_LENGTH)}…` : text
}
const switchWords = (on: boolean): string => (on ? 'on' : 'off')
const sharingWords = (shared: boolean): string => DETAIL_SHARING_OPTIONS[shared ? 1 : 0]!.label

function linesOf(stored: StoredFields, use24h: boolean): readonly (readonly [string[], string])[] {
  const { startAt, endAt, allDay, details, remindMinutesBefore: lead } = stored
  const time = {
    startAt: startAt?.toISOString() ?? null,
    endAt: endAt?.toISOString() ?? null,
    allDay,
  }
  const shared = details.filter((block) => block.shared).length
  const { label } = VISIBILITY_OPTIONS.find(({ value }) => value === stored.visibility)!
  return [
    [['title'], `title: ${textWords(stored.title)}`],
    [['startAt', 'endAt', 'allDay'], `time: ${timeWords(time, use24h)}`],
    [['location'], `location: ${textWords(stored.location)}`],
    [['description'], `description: ${textWords(stored.description)}`],
    [['color'], `color: ${textWords(stored.color)}`],
    [['visibility'], `visibility: ${label}`],
    [['locationVisible'], `location sharing: ${sharingWords(stored.locationVisible)}`],
    [['descriptionVisible'], `description sharing: ${sharingWords(stored.descriptionVisible)}`],
    [['fixed'], `Fixed: ${switchWords(stored.fixed)}`],
    [['tracked'], `tracking: ${switchWords(stored.tracked)}`],
    [['weeklyTarget'], `weekly target: ${textWords(stored.weeklyTarget)}`],
    [['details'], `details: ${details.length} in all, ${shared} shared`],
    [['remindMinutesBefore'], `reminder: ${lead === null ? 'none' : `${lead} min before`}`],
  ]
}

/**
 * What the person reads: what is stored for each field that differs from the form,
 * one short line each. Null for any other answer.
 */
export function alreadySavedText(result: object, use24h: boolean): string | null {
  if (!isAlreadySaved(result)) return null
  const { stored, differing } = result
  const lines = linesOf(stored, use24h)
    .filter(([fields]) => fields.some((field) => differing.includes(field)))
    .map(([, words]) => `Stored ${words}.`)
  return [ALREADY_SAVED, ...lines].join('\n')
}
