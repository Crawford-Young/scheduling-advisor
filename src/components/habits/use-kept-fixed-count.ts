'use client'
import * as React from 'react'
import { reportBoundaryError, sendClientError } from '@/lib/client-error'
import { countKeptFixedOccurrences } from '@/server/actions/series'

/** One count request: a new object each time a series dialog opens. */
interface CountRequest {
  readonly id: string
}

interface Settled {
  readonly request: CountRequest
  readonly count: number
}

const NONE_KEPT = 0
const COUNT_FAILED_MESSAGE = 'Could not count kept fixed occurrences'

/** A failed count is reported, never shown: the line is advisory. */
function reportCountFailure(error: unknown): void {
  reportBoundaryError(error, window.location.pathname, sendClientError)
}

/**
 * How many of a series' upcoming occurrences a rule change or a "delete
 * future" keeps because each is fixed on its own (#285), asked once each time
 * `open` turns true. Zero while closed, while the answer is on its way and when
 * the call fails, so a dialog shows its line only for an answer of one or more
 * and is never held up by the count. An answer belongs to the opening it was
 * asked for: a reopen reads zero until its own answer lands.
 */
export function useKeptFixedCount(seriesId: string, open: boolean): number {
  const request = React.useMemo<CountRequest | null>(
    () => (open ? { id: seriesId } : null),
    [seriesId, open],
  )
  const [settled, setSettled] = React.useState<Settled | null>(null)

  React.useEffect(() => {
    if (request === null) return
    let active = true
    countKeptFixedOccurrences(request)
      .then((result) => {
        if ('error' in result) {
          // A fixed message: the action's own error text stays out of the report.
          reportCountFailure(new Error(COUNT_FAILED_MESSAGE))
          return
        }
        if (active) setSettled({ request, count: result.data.count })
      })
      .catch(reportCountFailure)
    return () => {
      active = false
    }
  }, [request])

  return settled?.request === request ? settled.count : NONE_KEPT
}
