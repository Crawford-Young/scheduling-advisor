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

/** The same pair on a chosen toggle item, hovered or not. */
export const RATING_CHOSEN_CLASSES: Readonly<Record<DayRating, string>> = {
  1: 'data-[state=on]:bg-rating-1 data-[state=on]:text-rating-1-foreground data-[state=on]:hover:bg-rating-1 data-[state=on]:hover:text-rating-1-foreground',
  2: 'data-[state=on]:bg-rating-2 data-[state=on]:text-rating-2-foreground data-[state=on]:hover:bg-rating-2 data-[state=on]:hover:text-rating-2-foreground',
  3: 'data-[state=on]:bg-rating-3 data-[state=on]:text-rating-3-foreground data-[state=on]:hover:bg-rating-3 data-[state=on]:hover:text-rating-3-foreground',
  4: 'data-[state=on]:bg-rating-4 data-[state=on]:text-rating-4-foreground data-[state=on]:hover:bg-rating-4 data-[state=on]:hover:text-rating-4-foreground',
  5: 'data-[state=on]:bg-rating-5 data-[state=on]:text-rating-5-foreground data-[state=on]:hover:bg-rating-5 data-[state=on]:hover:text-rating-5-foreground',
}

export const RATING_ICONS: Readonly<Record<DayRating, LucideIcon>> = {
  1: Frown,
  2: Annoyed,
  3: Meh,
  4: Smile,
  5: Laugh,
}
