'use client'

import * as React from 'react'
import { Button, ToggleGroup, ToggleGroupItem } from '@/lib/ui'
import { cn } from '@/lib/utils'
import { DAY_RATINGS, MAX_DAY_RATING, isDayRating, type DayRating } from '@/lib/day-rating'
import { RATING_CHOSEN_CLASSES, RATING_ICONS } from './rating-styles'

// The 1-5 day rating (cybond-specs#34) as a radio group: each item shows its
// number and an icon, and a chosen item takes its rating's token colours. A
// chosen rating never un-presses; "Clear rating" is the explicit way back.

export interface RatingChoiceProps {
  /** The group's accessible name. */
  readonly label: string
  readonly value: DayRating | null
  readonly onChange: (rating: DayRating) => void
  /** Shown as "Clear rating" while a rating is chosen. */
  readonly onClear?: () => void
  /** A save is in flight: announced, but focus and controls stay put. */
  readonly busy?: boolean
  /** The day each item names: "Rate <subject> N of 5". */
  readonly subject?: string
}

export function RatingChoice({
  label,
  value,
  onChange,
  onClear,
  busy = false,
  subject = 'today',
}: RatingChoiceProps): React.JSX.Element {
  const ref = React.useRef<HTMLDivElement>(null)

  function clear(handler: () => void): void {
    handler()
    // The focused "Clear rating" unmounts; hand focus to the scale rather than
    // let it drop to <body>.
    ref.current?.querySelector<HTMLElement>('[role="radio"]')?.focus()
  }

  return (
    <div ref={ref} className="flex flex-wrap items-center gap-2">
      <ToggleGroup
        type="single"
        role="radiogroup"
        aria-label={label}
        aria-busy={busy}
        variant="outline"
        size="lg"
        value={value === null ? '' : String(value)}
        onValueChange={(next) => {
          const rating = Number(next)
          if (next !== '' && isDayRating(rating)) onChange(rating)
        }}
        className="flex-wrap justify-start"
      >
        {DAY_RATINGS.map((rating) => {
          const Icon = RATING_ICONS[rating]
          return (
            <ToggleGroupItem
              key={rating}
              value={String(rating)}
              aria-label={`Rate ${subject} ${rating} of ${MAX_DAY_RATING}`}
              className={cn('min-w-11 gap-1 px-2', RATING_CHOSEN_CLASSES[rating])}
            >
              <Icon aria-hidden="true" className="size-4" />
              <span>{rating}</span>
            </ToggleGroupItem>
          )
        })}
      </ToggleGroup>
      {value !== null && onClear !== undefined && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-h-11"
          onClick={() => clear(onClear)}
        >
          Clear rating
        </Button>
      )}
    </div>
  )
}
