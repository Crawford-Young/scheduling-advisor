import * as React from 'react'
import { cn } from '@/lib/utils'
import {
  buildLifeInWeeks,
  lifeSummaryText,
  lifeWeekOf,
  type LifeWeek,
  type RatedDay,
} from '@/lib/day-rating-views'
import { RatingGrid } from './rating-grid'
import {
  AHEAD_CLASS,
  CELL_FOCUS_CLASS,
  NOT_RATED_CLASS,
  RATING_FILL_CLASSES,
  gridCellProps,
} from './rating-styles'

// Life in weeks (cybond-specs#34): one row per calendar year from the birth
// year, 52 squares a row, out to the average life expectancy. The squares and
// gaps are a fixed 12px, so the grid is wider than the page and scrolls sideways.

const SUMMARY_ID = 'your-life-summary'
const AGE_LABEL_EVERY = 10

export interface LifeInWeeksViewProps {
  readonly birthYear: number
  readonly today: string
  readonly ratings: readonly RatedDay[]
}

function weekClass(week: LifeWeek): string {
  if (week.bucket !== null) return RATING_FILL_CLASSES[week.bucket]
  return week.state === 'future' ? AHEAD_CLASS : NOT_RATED_CLASS
}

export function LifeInWeeksView({
  birthYear,
  today,
  ratings,
}: LifeInWeeksViewProps): React.JSX.Element {
  const life = buildLifeInWeeks(birthYear, today, ratings)
  const now = lifeWeekOf(today, birthYear)

  return (
    <div className="space-y-3">
      <p id={SUMMARY_ID} className="text-sm">
        {lifeSummaryText(life)}
      </p>
      <RatingGrid
        label="Your life in weeks"
        describedBy={SUMMARY_ID}
        scroll
        startAtEnd={false}
        className="flex w-max flex-col gap-3"
      >
        {life.rows.map((row) => (
          <div
            role="row"
            key={row.age}
            className="grid grid-cols-[1.5rem_repeat(52,0.75rem)] gap-3"
          >
            {/* h-0: the label overflows down instead of making its row taller. */}
            <span
              data-age=""
              aria-hidden="true"
              className="text-muted-foreground h-0 text-[0.625rem] leading-none"
            >
              {row.age % AGE_LABEL_EVERY === 0 ? row.age : ''}
            </span>
            {row.weeks.map((week, index) => (
              <div
                role="gridcell"
                key={week.start}
                aria-label={week.label}
                data-state={week.state}
                {...gridCellProps(row.age, index, row.age === now.row && index === now.week)}
                className={cn('size-3 rounded-[1px]', CELL_FOCUS_CLASS, weekClass(week))}
              />
            ))}
          </div>
        ))}
      </RatingGrid>
    </div>
  )
}
