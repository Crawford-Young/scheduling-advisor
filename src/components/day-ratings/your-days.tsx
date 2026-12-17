import * as React from 'react'
import Link from 'next/link'
import { shiftDate } from '@/lib/day-rating'
import type { RatedDay } from '@/lib/day-rating-views'
import { YesterdayPrompt } from './yesterday-prompt'
import { YourDaysViews } from './your-days-views'

// "Your days" on /reflections (cybond-specs#34): the owner's own ratings as a
// year heatmap and, once a birth year is set, a life in weeks, led by the
// yesterday catch-up while yesterday is unrated. Owner-only data: rendered
// from getYourDays / getAllDayRatings on the owner's page only.

export interface YourDaysProps {
  readonly today: string
  readonly birthYear: number | null
  readonly ratings: readonly RatedDay[]
  /** The owner's day notes by local date (the days the rating sheet can open). */
  readonly notes?: Readonly<Record<string, string>>
  /** The local date of sign-up; days before it are left blank, never missed. */
  readonly joined?: string | null
}

const HEADING_ID = 'your-days-heading'
const NO_NOTES: Readonly<Record<string, string>> = {}

export function YourDays({
  today,
  birthYear,
  ratings,
  notes = NO_NOTES,
  joined = null,
}: YourDaysProps): React.JSX.Element {
  const yesterday = shiftDate(today, -1)
  return (
    <section id="your-days" aria-labelledby={HEADING_ID} className="scroll-mt-4 space-y-4">
      <h2 id={HEADING_ID} className="text-lg font-semibold">
        Your days
      </h2>
      {(joined === null || joined <= yesterday) && (
        <YesterdayPrompt
          date={yesterday}
          rating={ratings.find((day) => day.date === yesterday)?.rating ?? null}
          note={notes[yesterday] ?? null}
        />
      )}
      <YourDaysViews
        today={today}
        birthYear={birthYear}
        ratings={ratings}
        notes={notes}
        joined={joined}
      />
      {birthYear === null && (
        <p className="text-muted-foreground text-sm">
          Add your birth year in{' '}
          <Link
            href="/settings?from=reflections#profile"
            className="text-foreground underline underline-offset-4"
          >
            Settings
          </Link>{' '}
          to see your life in weeks.
        </p>
      )}
    </section>
  )
}
