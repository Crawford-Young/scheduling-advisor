/** Making, changing and deleting events: what the server answered, and what that shows at once. */
import { useQueryClient } from '@tanstack/react-query'
import * as Crypto from 'expo-crypto'
import { useMemo } from 'react'

import type { ErrorCode } from '@/api/contract'
import type {
  CreateEventRequest,
  DeleteEventQuery,
  EditEventRequest,
  EventDetail,
  SeriesDeletePreview,
} from '@/pure/types'

import { useData } from './DataProvider'
import { afterSeriesDelete, showWritten, type Written } from './event-changes'
import type { ApiFailure } from './source'

/** Written, or it was so already. The screens show it from now on. */
export interface Saved {
  readonly outcome: 'saved'
  readonly event: EventDetail
}
/** Gone, by this delete or an earlier one. */
export interface Deleted {
  readonly outcome: 'deleted'
}
/** Nothing was written: the event is this now, and the screens show it so. */
export interface ChangedElsewhere {
  readonly outcome: 'changed_elsewhere'
  readonly event: EventDetail
}
/** Nothing was written. `refusalText` has the sentence; without a code it is a general one. */
export interface Refused {
  readonly outcome: 'refused'
  readonly code: ErrorCode | undefined
}
/** Nothing is known to be written: the same request again is safe. */
export interface Unknown {
  readonly outcome: 'unknown'
  readonly kind: ApiFailure['kind']
}
export interface PreviewLoaded {
  readonly outcome: 'loaded'
  readonly preview: SeriesDeletePreview
}

export interface EventWrites {
  /**
   * With an id the server has already, the answer is the event as the first try made it. When the
   * person typed on since then, `changesOf(event, draft)` has what is still to be sent.
   */
  readonly create: (request: CreateEventRequest) => Promise<Saved | Refused | Unknown>
  readonly edit: (
    eventId: string,
    request: EditEventRequest,
  ) => Promise<Saved | ChangedElsewhere | Refused | Unknown>
  readonly remove: (
    eventId: string,
    query: DeleteEventQuery,
  ) => Promise<Deleted | ChangedElsewhere | Refused | Unknown>
  readonly previewSeriesDelete: (eventId: string) => Promise<PreviewLoaded | Refused | Unknown>
  /**
   * After a change that nobody answered: the event as the server holds it now, which the screens
   * show from then on. Null when nobody answers this either.
   */
  readonly loadAgain: (
    event: Pick<EventDetail, 'id' | 'seriesId'>,
  ) => Promise<EventDetail | 'gone' | null>
}

/** The id of a new event: one for each form, kept for all its tries but after `not_saved`. */
export function newEventId(): string {
  return Crypto.randomUUID()
}

function failed({ kind, code }: ApiFailure): Refused | Unknown {
  return kind === 'refused' ? { outcome: 'refused', code } : { outcome: 'unknown', kind }
}

/** The server may have written, or not: no answer says which. */
const UNANSWERED: readonly ApiFailure['kind'][] = ['offline', 'server', 'unreadable']

/** The one way an event is made, changed or deleted. Nothing waits here: each needs the server. */
export function useEventWrites(): EventWrites {
  const { mode, source } = useData()
  const client = useQueryClient()

  return useMemo(() => {
    const show = (written: Written): Promise<void> => showWritten(client, mode, written)

    async function saved(event: EventDetail, scope: Written['scope']): Promise<Saved> {
      await show({ eventId: event.id, scope, now: event })
      return { outcome: 'saved', event }
    }

    /** After a write: what it would have touched is loaded again when no answer says. */
    async function lost(
      written: Omit<Written, 'now'>,
      error: ApiFailure,
    ): Promise<Refused | Unknown> {
      if (UNANSWERED.includes(error.kind)) await show({ ...written, now: null })
      return failed(error)
    }

    /** Of a change or a delete: what was refused is shown as the server holds it. */
    async function notWritten(
      eventId: string,
      scope: Written['scope'],
      error: ApiFailure,
      wanted?: Written['wanted'],
    ): Promise<ChangedElsewhere | Refused | Unknown> {
      const { kind, code, event } = error
      if (kind !== 'refused') return lost({ eventId, scope, ...(wanted && { wanted }) }, error)
      if (code === 'event_changed' && event !== undefined) {
        await show({ eventId, scope, now: event })
        return { outcome: 'changed_elsewhere', event }
      }
      await show({ eventId, scope, now: code === 'not_found' ? 'gone' : null })
      return failed(error)
    }

    return {
      async create(request) {
        const answer = await source.createEvent(request)
        if (answer.ok) return saved(answer.data.event, 'event')
        const { code, event } = answer.error
        // An earlier try made it, and only its answer was lost.
        if (code === 'already_exists' && event !== undefined) return saved(event, 'event')
        const { id: eventId, startAt, endAt } = request
        return lost({ eventId, scope: 'event', wanted: { startAt, endAt } }, answer.error)
      },

      async edit(eventId, request) {
        const answer = await source.editEvent(eventId, request)
        const { scope, timeSeen } = request
        if (answer.ok) return saved(answer.data.event, scope)
        const { startAt = timeSeen.startAt, endAt = timeSeen.endAt } = request
        return notWritten(eventId, scope, answer.error, { startAt, endAt })
      },

      async remove(eventId, query) {
        const { scope } = query
        const answer = await source.deleteEvent(eventId, query)
        const code = answer.ok ? undefined : answer.error.code
        if (scope === 'series' && (answer.ok || code === 'not_in_series')) {
          const after = answer.ok ? afterSeriesDelete(client, mode, eventId) : { now: null }
          await show({ eventId, scope, ...after })
          return { outcome: 'deleted' }
        }
        if (answer.ok || code === 'not_found') {
          await show({ eventId, scope, now: 'gone' })
          return { outcome: 'deleted' }
        }
        return notWritten(eventId, scope, answer.error)
      },

      async previewSeriesDelete(eventId) {
        const answer = await source.getSeriesDeletePreview(eventId)
        if (answer.ok) return { outcome: 'loaded', preview: answer.data }
        const { code } = answer.error
        if (code === 'not_found' || code === 'not_in_series') {
          await show({ eventId, scope: 'event', now: code === 'not_found' ? 'gone' : null })
        }
        return failed(answer.error)
      },

      async loadAgain({ id: eventId, seriesId }) {
        // Not through the queries: a load that began before the change could answer for it.
        const answer = await source.getEvent(eventId)
        if (!answer.ok && answer.error.code !== 'not_found') return null
        const now = answer.ok ? answer.data : 'gone'
        await show({ eventId, scope: seriesId === null ? 'event' : 'series', now })
        return now
      },
    }
  }, [client, mode, source])
}
