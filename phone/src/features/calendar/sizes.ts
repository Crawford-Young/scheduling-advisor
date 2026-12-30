import type { CalendarViewName } from '@/pure/calendar'

export type GridViewName = Exclude<CalendarViewName, 'agenda'>

interface TextSize {
  readonly fontSize: number
  readonly lineHeight: number
}

/** What a view of the hour grid is drawn with, in points. */
export interface GridSizes {
  /** The height of an hour. */
  readonly hour: number
  /** The room for the hours beside the grid. */
  readonly gutter: number
  readonly hourText: number
  readonly title: TextSize
  /** The second line of a block; null where there is no room for one. */
  readonly sub: TextSize | null
  readonly letterSpacing: number
  readonly radius: number
  /** The edge of a fixed event. */
  readonly edge: number
  readonly padX: number
  readonly padY: number
  /** Narrow blocks give the right side to the words, and cut them without dots. */
  readonly tight: boolean
  /** How far text grows with the system's: narrow columns hold only so much. */
  readonly maxTextScale: number
  /** The free strip at the right of the last day. */
  readonly endGap: number
}

export const SIZES: Readonly<Record<GridViewName, GridSizes>> = {
  day: {
    hour: 56,
    gutter: 52,
    hourText: 11,
    title: { fontSize: 14, lineHeight: 18 },
    sub: { fontSize: 12.5, lineHeight: 16 },
    letterSpacing: 0,
    radius: 8,
    edge: 5,
    padX: 8,
    padY: 5,
    tight: false,
    maxTextScale: 3,
    endGap: 12,
  },
  'three-days': {
    hour: 50,
    gutter: 52,
    hourText: 11,
    title: { fontSize: 13, lineHeight: 16 },
    sub: null,
    letterSpacing: 0,
    radius: 7,
    edge: 4,
    padX: 6,
    padY: 4,
    tight: false,
    maxTextScale: 1.6,
    endGap: 2,
  },
  week: {
    hour: 42,
    gutter: 40,
    hourText: 10,
    title: { fontSize: 10.5, lineHeight: 12 },
    sub: null,
    letterSpacing: -0.3,
    radius: 5,
    edge: 3,
    padX: 3,
    padY: 3,
    tight: true,
    maxTextScale: 1.4,
    endGap: 2,
  },
}

/** Hours and day names share narrow strips, so they grow with the system's text only this far. */
export const MAX_STRIP_SCALE = 1.6

/** The room for the hours, which grows with their text. */
export function gutterOf(sizes: GridSizes, fontScale: number): number {
  return sizes.gutter * Math.min(fontScale, sizes.maxTextScale, MAX_STRIP_SCALE)
}
