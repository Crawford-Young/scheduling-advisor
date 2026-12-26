'use client'
import * as React from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
import { reportBoundaryError, sendClientError } from '@/lib/client-error'
import { NONE_ADDED, type AddedAtDeleteCount } from '@/lib/series-added'
import { countAddedEvents } from '@/server/actions/series-added'

/** One count request: a new object each time the delete question opens. */
interface CountRequest {
  readonly id: string
}

interface Settled {
  readonly request: CountRequest
  readonly added: AddedAtDeleteCount
}

/** A count call that throws is reported, never shown: the events are kept unless chosen. */
function reportCountFailure(error: unknown): void {
  reportBoundaryError(error, window.location.pathname, sendClientError)
  noticeActionError(error)
}

/**
 * The events added to a series (cybond-specs#46), asked once each time its
 * delete question opens. None while closed, while the answer is on its way and
 * when the call fails or is refused: the question then reads as for a series
 * without any, and the delete keeps them. An answer belongs to the opening it
 * was asked for.
 */
export function useAddedCount(seriesId: string, open: boolean): AddedAtDeleteCount {
  const request = React.useMemo<CountRequest | null>(
    () => (open ? { id: seriesId } : null),
    [seriesId, open],
  )
  const [settled, setSettled] = React.useState<Settled | null>(null)

  React.useEffect(() => {
    if (request === null) return
    let active = true
    countAddedEvents(request.id)
      .then((result) => {
        if ('error' in result) return
        if (active) setSettled({ request, added: result.data })
      })
      .catch(reportCountFailure)
    return () => {
      active = false
    }
  }, [request])

  return settled?.request === request ? settled.added : NONE_ADDED
}
