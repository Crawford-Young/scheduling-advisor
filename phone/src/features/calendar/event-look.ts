import type { ScheduleEvent } from '@/pure/types'
import { eventColor } from '@/theme/event-colors'
import type { GridSizes } from './sizes'

/** Text on every event colour, in both themes. */
export const ON_EVENT = '255 255 255'

/** The colour of an event's block and bar. */
export function fillOf(event: ScheduleEvent): string {
  return eventColor(event.color)
}

export interface FaceLines {
  /** How many lines the title may take. */
  readonly title: number
  /** Whether the second line fits below it. */
  readonly sub: boolean
  /** How far the text may grow with the system's. */
  readonly titleScale: number
}

/** What fits in a block of this height. A low one keeps its one line whole. */
export function faceLines(sizes: GridSizes, height: number, fontScale: number): FaceLines {
  const { title, sub, padY, maxTextScale } = sizes
  const scale = Math.min(fontScale, maxTextScale)
  const line = title.lineHeight * scale
  const room = height - 2 * padY
  const subLine = sub === null ? 0 : sub.lineHeight * scale
  const hasSub = sub !== null && room >= line + subLine
  const lines = Math.max(1, Math.floor((hasSub ? room - subLine : room) / line))
  return {
    title: lines,
    sub: hasSub,
    titleScale:
      lines === 1 && !hasSub
        ? Math.min(maxTextScale, Math.max(1, height / title.lineHeight))
        : maxTextScale,
  }
}
