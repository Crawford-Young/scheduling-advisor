'use client'
import * as React from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
import { reportBoundaryError, sendClientError } from '@/lib/client-error'
import { NONE_ADDED, type AddedAtDeleteCount } from '@/lib/series-added'
import { countAddedEvents } from '@/server/actions/series-added'

/** How long the delete question waits for its count before opening without it. */
export const ADDED_COUNT_WAIT_MS = 2_000

/** One count request: a new object each time the delete question opens. */
interface CountRequest {
  readonly id: string
}

interface Settled {
  readonly request: CountRequest
  readonly added: AddedAtDeleteCount
}

/**
 * The events added to a series (cybond-specs#46), asked once each time its
 * delete question is asked for. Null until the answer lands, so the question
 * can open with it in place. A call that fails, is refused or has not answered
 * in `ADDED_COUNT_WAIT_MS` answers none: the question then reads as for a series
 * without any, and the delete keeps them. The first answer stands, and belongs
 * to the asking it was made for.
 */
export function useAddedCount(seriesId: string, asked: boolean): AddedAtDeleteCount | null {
  const request = React.useMemo<CountRequest | null>(
    () => (asked ? { id: seriesId } : null),
    [seriesId, asked],
  )
  const [settled, setSettled] = React.useState<Settled | null>(null)

  React.useEffect(() => {
    if (request === null) return
    let active = true
    const settle = (added: AddedAtDeleteCount): void => {
      if (!active) return
      active = false
      setSettled({ request, added })
    }
    const wait = window.setTimeout(() => settle(NONE_ADDED), ADDED_COUNT_WAIT_MS)
    countAddedEvents(request.id)
      .then((result) => settle('error' in result ? NONE_ADDED : result.data))
      .catch((error: unknown) => {
        // Reported, never shown in the question: the events are kept unless chosen.
        reportBoundaryError(error, window.location.pathname, sendClientError)
        noticeActionError(error)
        settle(NONE_ADDED)
      })
    return () => {
      active = false
      window.clearTimeout(wait)
    }
  }, [request])

  return request !== null && settled?.request === request ? settled.added : null
}
