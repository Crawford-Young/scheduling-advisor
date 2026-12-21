'use client'

import * as React from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/lib/ui'
import { RATING_EDIT_DAYS_BACK, daysBefore } from '@/lib/day-rating'
import { cn } from '@/lib/utils'
import { buildYearHeatmap, type RatedDay } from '@/lib/day-rating-views'
import { YearHeatmapView } from './year-heatmap'
import { EarlierDays } from './earlier-days'
import { DayLookup } from './day-lookup'
import { LifeInWeeksView } from './life-in-weeks'
import { RatingLegend } from './rating-legend'
import { DayRatingSheet } from './day-rating-sheet'
import { useLocalToday } from './use-local-today'
import { AHEAD_CLASS, NOT_RATED_CLASS, OPEN_CLASS } from './rating-styles'

// The client island behind "Your days": it takes the ratings as compact data
// and builds the cells itself, so a life of ~3,800 squares is never shipped
// as server-rendered elements in the page payload.

export interface YourDaysViewsProps {
  readonly today: string
  readonly birthYear: number | null
  readonly ratings: readonly RatedDay[]
  /**
   * The owner's day notes by local date, for the days that can still be edited; a day
   * without one has no key. An older day's note is read when its sheet opens.
   */
  readonly notes: Readonly<Record<string, string>>
  /** The local date of sign-up; the heatmap leaves earlier days blank. */
  readonly joined: string | null
}

type View = 'year' | 'life'

/** The non-rating squares each view draws, as [label, swatch class]. */
const SQUARE_KEYS: Readonly<Record<View, readonly (readonly [string, string])[]>> = {
  year: [
    ['Missed', NOT_RATED_CLASS],
    ['Not rated yet', OPEN_CLASS],
  ],
  life: [
    ['Not rated', NOT_RATED_CLASS],
    ['Ahead', AHEAD_CLASS],
  ],
}

function SquareKey({ view }: { readonly view: View }): React.JSX.Element {
  const swatch = 'inline-block size-4 rounded-sm'
  return (
    <ul aria-label="Other squares" className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
      {SQUARE_KEYS[view].map(([label, square]) => (
        <li key={label} className="flex items-center gap-2">
          <span aria-hidden="true" className={cn(swatch, square)} />
          {label}
        </li>
      ))}
    </ul>
  )
}

/** The day the sheet is for, and whether it is showing. */
interface SheetState {
  readonly date: string
  readonly open: boolean
}

export function YourDaysViews({
  today: serverToday,
  birthYear,
  ratings,
  notes,
  joined,
}: YourDaysViewsProps): React.JSX.Element {
  // Moves on at each local midnight while the page stays open (#268), so a day
  // that has left the edit window reads as read-only without a refresh.
  const today = useLocalToday(serverToday)
  const [view, setView] = React.useState<View>('year')
  const [sheet, setSheet] = React.useState<SheetState | null>(null)
  // The square that opened the sheet (focused by the tap or the key) gets focus back.
  const opener = React.useRef<HTMLElement | null>(null)
  const root = React.useRef<HTMLDivElement>(null)

  function editDay(date: string, activated: HTMLElement): void {
    opener.current = activated
    setSheet({ date, open: true })
  }

  // A refresh can remove the opener (its day left the shown window): the same
  // day's row, else the list heading, else the heatmap's tab stop (a removed cell
  // may have been it, so today's cell after that), never <body>.
  function fallbackFocus(date: string): HTMLElement | null {
    const find = (selector: string): HTMLElement | null =>
      root.current?.querySelector<HTMLElement>(selector) ?? null
    return (
      find(`[data-earlier-row="${date}"]`) ??
      find('[data-earlier-heading]') ??
      find('[data-cell][tabindex="0"]') ??
      find(`[data-cell][data-date="${today}"]`)
    )
  }

  const heatmap = buildYearHeatmap(today, ratings, joined)
  const year = (
    <div ref={root} className="space-y-4">
      <YearHeatmapView heatmap={heatmap} onEditDay={editDay} />
      <EarlierDays heatmap={heatmap} onEditDay={editDay} />
      <DayLookup heatmap={heatmap} />
      {sheet !== null && (
        <DayRatingSheet
          date={sheet.date}
          rating={ratings.find((day) => day.date === sheet.date)?.rating ?? null}
          note={notes[sheet.date] ?? null}
          readOnly={daysBefore(sheet.date, today) > RATING_EDIT_DAYS_BACK}
          open={sheet.open}
          onOpenChange={(open) => setSheet({ date: sheet.date, open })}
          returnFocusRef={opener}
          fallbackFocus={() => fallbackFocus(sheet.date)}
        />
      )}
    </div>
  )
  const keys = (
    <div className="flex flex-wrap gap-x-6 gap-y-2">
      <RatingLegend />
      <SquareKey view={view} />
    </div>
  )
  if (birthYear === null) {
    return (
      <div className="space-y-4">
        {year}
        {keys}
      </div>
    )
  }
  return (
    <div className="space-y-4">
      <Tabs value={view} onValueChange={(next) => setView(next as View)}>
        <TabsList aria-label="Your days views">
          <TabsTrigger value="year" className="min-h-11">
            Year
          </TabsTrigger>
          <TabsTrigger value="life" className="min-h-11">
            Life in weeks
          </TabsTrigger>
        </TabsList>
        <TabsContent value="year" className="mt-4">
          {year}
        </TabsContent>
        <TabsContent value="life" className="mt-4">
          <LifeInWeeksView birthYear={birthYear} today={today} ratings={ratings} />
        </TabsContent>
      </Tabs>
      {keys}
    </div>
  )
}
