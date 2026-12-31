import type { EventCreateInput } from '@/components/forms/event-form-submit'
import { isStaleBuildError, UNCONFIRMED_DURATION_MS } from '@/lib/action-error-notice'
import { ALREADY_SAVED, alreadySavedText, type AlreadySaved } from '@/lib/already-saved'
import { dropMarks, sameContent } from '@/lib/edited-marks'
import { instantMs } from '@/lib/event-time-change'
import { isSignedOutActionError } from '@/lib/login-callback'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { toast } from '@/lib/ui'
import { createEvent } from '@/server/actions/events'

/** A later try that is refused: the one before it had no answer. */
export const EARLIER_TRY_REFUSED =
  'Could not save this. An earlier try may already be saved: check your calendar before you try again.'
/** A later try that was not sent: sent, it could store what an earlier one did again. */
export const NOT_SENT_AGAIN =
  'An earlier try may already be saved. Check your calendar. If it isn’t there, close this and add it again.'

/** What one save of a create form makes. */
export type CreateKind = 'event' | 'events' | 'series'

type EventFields = Partial<EventCreateInput>

/** One create form from opening to a confirmed save: every try sends the same ids. */
export interface CreateForm {
  readonly eventId: string
  readonly seriesId: string
  /** What it duplicates: every try names it, and it caps the sharing of a new copy. */
  readonly duplicateOf?: string
  /** What the server stores for a field a try leaves out. */
  readonly leftOut: EventFields
  /** What each try with no answer would have made: any of them may be stored. */
  readonly unanswered: CreateKind[]
  /** Its event is stored otherwise than it shows: it sends nothing more. */
  alreadySaved: AlreadySaved | null
}

export function openCreateForm(duplicateOf?: string, shareDetails = false): CreateForm {
  return {
    eventId: crypto.randomUUID(),
    seriesId: crypto.randomUUID(),
    duplicateOf,
    leftOut: {
      locationVisible: shareDetails,
      descriptionVisible: shareDetails,
      tracked: false,
      weeklyTarget: null,
      fixed: false,
      details: [],
      remindMinutesBefore: null,
    },
    unanswered: [],
    alreadySaved: null,
  }
}

interface NotSentAgain {
  readonly error: typeof NOT_SENT_AGAIN
}

/** Only one event or one series has an id, which a second save of the same kind sends again. */
function canSend({ unanswered }: CreateForm, kind: CreateKind): boolean {
  return unanswered.every((earlier) => earlier === kind && kind !== 'events')
}

/**
 * Runs one save of the form, unless its event is already saved or the save could
 * store what an earlier one did again, and notes it when it had no answer. One
 * turned away signed out, or from an older build, stored nothing.
 */
export async function sendTry<T>(
  form: CreateForm,
  kind: CreateKind,
  save: () => Promise<T>,
): Promise<T | AlreadySaved | NotSentAgain> {
  if (form.alreadySaved) return form.alreadySaved
  if (!canSend(form, kind)) return { error: NOT_SENT_AGAIN }
  try {
    return await save()
  } catch (error) {
    if (!isSignedOutActionError(error) && !isStaleBuildError(error)) form.unanswered.push(kind)
    throw error
  }
}

function earlierTryText(result: object, form: CreateForm, use24h: boolean): string | null {
  if ('error' in result && result.error === NOT_SENT_AGAIN) return NOT_SENT_AGAIN
  return (
    alreadySavedText(result, use24h) ?? (form.unanswered.length > 0 ? EARLIER_TRY_REFUSED : null)
  )
}

/**
 * Says why a save of the form made nothing: `failure`, or what an earlier try has
 * to do with it, with time to read that and each of its lines on its own.
 */
export function noticeNotCreated(
  result: object,
  form: CreateForm,
  failure: string,
  use24h: boolean,
): void {
  const text = earlierTryText(result, form, use24h)
  if (text === null) toast.error(failure)
  else toast.error(text, { duration: UNCONFIRMED_DURATION_MS, className: 'whitespace-pre-line' })
}

// Text is stored as the short form sent it, and trimmed by the full form.
const textOf = (value: unknown): unknown =>
  typeof value === 'string' ? value.trim() || null : value

function sameValue(typed: unknown, stored: unknown): boolean {
  if (stored instanceof Date) return instantMs(typed as string | null) === stored.getTime()
  if (Array.isArray(stored)) {
    return sameContent(dropMarks(typed as DetailBlock[]), dropMarks(stored as DetailBlock[]))
  }
  return textOf(typed) === textOf(stored)
}

/**
 * Creates the form's event. A repeated id makes no second one and writes nothing:
 * the server answers with the row an earlier try stored, as it is now. When that is
 * not what the form shows, the answer says so, and the form is done.
 */
export async function createEventOnce(
  form: CreateForm,
  input: EventFields,
): Promise<Awaited<ReturnType<typeof createEvent>> | AlreadySaved> {
  const { eventId: id, duplicateOf } = form
  const result = await createEvent({ ...input, id, ...(duplicateOf && { duplicateOf }) })
  if ('error' in result || !form.unanswered.includes('event')) return result

  const stored = result.data
  const given = Object.entries(input).filter(([, value]) => value !== undefined)
  const shown: EventFields = { ...form.leftOut, ...Object.fromEntries(given) }
  const differing = (Object.keys(shown) as (keyof EventCreateInput)[]).filter(
    (field) => !sameValue(shown[field], stored[field]),
  )
  if (differing.length === 0) return result
  form.alreadySaved = { error: ALREADY_SAVED, stored, differing }
  return form.alreadySaved
}
