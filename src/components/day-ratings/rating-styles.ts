// Static class strings per rating (Tailwind scans for whole class names), plus
// the icon that goes with each number, so colour is never the only cue.
import { Annoyed, Frown, Laugh, Meh, Smile, type LucideIcon } from 'lucide-react'
import type { DayRating } from '@/lib/day-rating'

/** The rating's fill with its foreground: swatches, heatmap cells. */
export const RATING_FILL_CLASSES: Readonly<Record<DayRating, string>> = {
  1: 'bg-rating-1 text-rating-1-foreground',
  2: 'bg-rating-2 text-rating-2-foreground',
  3: 'bg-rating-3 text-rating-3-foreground',
  4: 'bg-rating-4 text-rating-4-foreground',
  5: 'bg-rating-5 text-rating-5-foreground',
}

/** The same pair on a chosen toggle item, hovered or not, with the border to match the fill. */
export const RATING_CHOSEN_CLASSES: Readonly<Record<DayRating, string>> = {
  1: 'data-[state=on]:border-rating-1 data-[state=on]:bg-rating-1 data-[state=on]:text-rating-1-foreground data-[state=on]:hover:bg-rating-1 data-[state=on]:hover:text-rating-1-foreground',
  2: 'data-[state=on]:border-rating-2 data-[state=on]:bg-rating-2 data-[state=on]:text-rating-2-foreground data-[state=on]:hover:bg-rating-2 data-[state=on]:hover:text-rating-2-foreground',
  3: 'data-[state=on]:border-rating-3 data-[state=on]:bg-rating-3 data-[state=on]:text-rating-3-foreground data-[state=on]:hover:bg-rating-3 data-[state=on]:hover:text-rating-3-foreground',
  4: 'data-[state=on]:border-rating-4 data-[state=on]:bg-rating-4 data-[state=on]:text-rating-4-foreground data-[state=on]:hover:bg-rating-4 data-[state=on]:hover:text-rating-4-foreground',
  5: 'data-[state=on]:border-rating-5 data-[state=on]:bg-rating-5 data-[state=on]:text-rating-5-foreground data-[state=on]:hover:bg-rating-5 data-[state=on]:hover:text-rating-5-foreground',
}

/** A missed day or a lived week with no rating: one neutral grey token, 3:1 in both themes. */
export const NOT_RATED_CLASS = 'bg-rating-none'

/** A week not yet lived: an empty outline, full muted-foreground for 3:1. */
export const AHEAD_CLASS = 'border border-muted-foreground'

/**
 * Today or yesterday with no rating yet: the same empty outline, still open,
 * so a filled grey square always means a day that was missed.
 */
export const OPEN_CLASS = AHEAD_CLASS

/** A cell's focus mark: shown on tap too, so the readout line has a visible source. */
export const CELL_FOCUS_CLASS = 'outline-offset-1 focus:outline-2 focus:outline-foreground'

/** A cell the grid's keyboard can land on: its position and its tab stop. */
export interface GridCellProps {
  readonly 'data-cell': ''
  readonly 'data-row': number
  readonly 'data-col': number
  readonly tabIndex: 0 | -1
}

/** Marks a grid cell for `RatingGrid`'s roving focus; `current` is the one tab stop. */
export function gridCellProps(row: number, col: number, current: boolean): GridCellProps {
  return { 'data-cell': '', 'data-row': row, 'data-col': col, tabIndex: current ? 0 : -1 }
}

export const RATING_ICONS: Readonly<Record<DayRating, LucideIcon>> = {
  1: Frown,
  2: Annoyed,
  3: Meh,
  4: Smile,
  5: Laugh,
}
