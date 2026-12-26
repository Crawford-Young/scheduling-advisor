// An open series' week on the Events page (cybond-specs#46): one line per time
// of each weekday, worded as the merge preview words it. A server component.
import * as React from 'react'
import { formatSeriesDayLine, type SeriesDayLine } from '@/lib/series-pattern-words'

export interface SeriesDaysProps {
  /** Empty when the series' own entry already says every day (`distinctDays`). */
  readonly days: readonly (SeriesDayLine & { readonly slot: number })[]
  readonly use24h: boolean
}

export function SeriesDays({ days, use24h }: SeriesDaysProps): React.JSX.Element | null {
  const headingId = React.useId()
  if (days.length === 0) return null
  return (
    <section aria-labelledby={headingId} className="space-y-1">
      <h4 id={headingId} className="text-sm font-semibold">
        Days
      </h4>
      <ul aria-labelledby={headingId} className="space-y-1 text-sm wrap-anywhere">
        {days.map((day) => (
          <li key={`${day.weekday}-${day.slot}`}>{formatSeriesDayLine(day, use24h)}</li>
        ))}
      </ul>
    </section>
  )
}
