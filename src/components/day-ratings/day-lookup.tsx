import * as React from 'react'
import { Input, Label } from '@/lib/ui'
import { firstShownDate, heatmapDayOn, longDayName, type YearHeatmap } from '@/lib/day-rating-views'

// "Look up a day" (#239, WCAG 2.5.8): a day past the edit window is a 12 px
// heatmap square that opens nothing, and only the rated ones have a row in
// "Read an older day". This one 44 px date field reads any drawn day, a missed
// one included, the way its square names it.

const PICK_HINT = 'Pick a date to read its rating.'
const NOT_SHOWN = 'That date is not on your year.'

export interface DayLookupProps {
  readonly heatmap: YearHeatmap
}

export function DayLookup({ heatmap }: DayLookupProps): React.JSX.Element {
  const headingId = React.useId()
  const fieldId = React.useId()
  const hintId = React.useId()
  const [date, setDate] = React.useState('')
  const first = firstShownDate(heatmap)
  const day = heatmapDayOn(heatmap, date)
  const result = date === '' ? PICK_HINT : day !== null ? day.label : NOT_SHOWN
  return (
    <section aria-labelledby={headingId} className="space-y-2">
      <h3 id={headingId} className="text-sm font-semibold">
        Look up a day
      </h3>
      <div className="space-y-1">
        <Label htmlFor={fieldId} className="text-sm">
          Day to look up
        </Label>
        <p id={hintId} className="text-muted-foreground text-sm">
          Any day from {longDayName(first)} to today, the squares too small to tap included.
        </p>
        <Input
          id={fieldId}
          type="date"
          min={first}
          max={heatmap.today}
          value={date}
          onChange={(event) => setDate(event.target.value)}
          aria-describedby={hintId}
          className="h-11 w-auto"
        />
      </div>
      <p role="status" className="text-sm">
        {result}
      </p>
    </section>
  )
}
