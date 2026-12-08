import * as React from 'react'
import { cn } from '@/lib/utils'
import { DAY_RATINGS, DAY_RATING_LABELS } from '@/lib/day-rating'
import { RATING_FILL_CLASSES } from './rating-styles'

// The key to the rating colours (cybond-specs#34): each swatch carries its
// number on the fill, and the word sits beside it. Server-safe.

export interface RatingLegendProps {
  readonly className?: string
}

export function RatingLegend({ className }: RatingLegendProps): React.JSX.Element {
  return (
    <ul
      aria-label="Rating colours"
      className={cn('flex flex-wrap gap-x-4 gap-y-2 text-sm', className)}
    >
      {DAY_RATINGS.map((rating) => (
        <li key={rating} className="flex items-center gap-2">
          <span
            data-rating-swatch=""
            className={cn(
              'inline-flex size-6 items-center justify-center rounded text-xs font-medium',
              RATING_FILL_CLASSES[rating],
            )}
          >
            {rating}
          </span>{' '}
          {DAY_RATING_LABELS[rating]}
        </li>
      ))}
    </ul>
  )
}
