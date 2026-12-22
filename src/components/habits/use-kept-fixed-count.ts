'use client'
import * as React from 'react'
import { reportBoundaryError, sendClientError } from '@/lib/client-error'
import type { KeptCountKind } from '@/lib/schemas/series'
import { countKeptFixedOccurrences } from '@/server/actions/series'
import { noticeActionError } from '@/lib/action-error-notice'

/** One count request: a new object each time a series dialog opens. */
interface CountRequest {
  readonly id: string
  readonly kind: KeptCountKind
}

interface Settled {
  readonly request: CountRequest
  readonly count: number
}

const NONE_KEPT = 0

/** A count call that throws is reported, never shown: the line is advisory. */
function reportCountFailure(error: unknown): void {
  reportBoundaryError(error, window.location.pathname, sendClientError)
  noticeActionError(error)
}

/**
 * How many of a series' upcoming occurrences a rule change (`edit`) or a "delete
 * future" (`delete`) keeps (#285, #481), asked once each time
 * `open` turns true. Zero while closed, while the answer is on its way and when
 * the call fails or is refused, so a dialog shows its line only for an answer of one or more
 * and is never held up by the count. An answer belongs to the opening it was
 * asked for: a reopen reads zero until its own answer lands.
 */
export function useKeptFixedCount(seriesId: string, open: boolean, kind: KeptCountKind): number {
  const request = React.useMemo<CountRequest | null>(
    () => (open ? { id: seriesId, kind } : null),
    [seriesId, open, kind],
  )
  const [settled, setSettled] = React.useState<Settled | null>(null)

  React.useEffect(() => {
    if (request === null) return
    let active = true
    countKeptFixedOccurrences(request)
      .then((result) => {
        // An `{ error }` answer is the action refusing (signed out, rate
        // limited, an id it does not accept): an outcome it already answered
        // for, so nothing is reported (#291). Only a call that throws is.
        if ('error' in result) return
        if (active) setSettled({ request, count: result.data.count })
      })
      .catch(reportCountFailure)
    return () => {
      active = false
    }
  }, [request])

  return settled?.request === request ? settled.count : NONE_KEPT
}
