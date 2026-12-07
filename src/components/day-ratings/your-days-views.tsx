'use client'

import * as React from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/lib/ui'
import { cn } from '@/lib/utils'
import { buildYearHeatmap, type RatedDay } from '@/lib/day-rating-views'
import { YearHeatmapView } from './year-heatmap'
import { LifeInWeeksView } from './life-in-weeks'
import { RatingLegend } from './rating-legend'
import { AHEAD_CLASS, NOT_RATED_CLASS } from './rating-styles'

// The client island behind "Your days": it takes the ratings as compact data
// and builds the cells itself, so a life of ~3,800 squares is never shipped
// as server-rendered elements in the page payload.

export interface YourDaysViewsProps {
  readonly today: string
  readonly birthYear: number | null
  readonly ratings: readonly RatedDay[]
}

type View = 'year' | 'life'

function SquareKey({ ahead }: { readonly ahead: boolean }): React.JSX.Element {
  const swatch = 'inline-block size-4 rounded-sm'
  return (
    <ul aria-label="Other squares" className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
      <li className="flex items-center gap-2">
        <span aria-hidden="true" className={cn(swatch, NOT_RATED_CLASS)} />
        Not rated
      </li>
      {ahead && (
        <li className="flex items-center gap-2">
          <span aria-hidden="true" className={cn(swatch, AHEAD_CLASS)} />
          Ahead
        </li>
      )}
    </ul>
  )
}

export function YourDaysViews({
  today,
  birthYear,
  ratings,
}: YourDaysViewsProps): React.JSX.Element {
  const [view, setView] = React.useState<View>('year')
  const year = <YearHeatmapView heatmap={buildYearHeatmap(today, ratings)} />
  const keys = (
    <div className="flex flex-wrap gap-x-6 gap-y-2">
      <RatingLegend />
      <SquareKey ahead={view === 'life'} />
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
