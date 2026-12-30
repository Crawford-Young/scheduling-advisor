import type { ScheduleEvent } from '@/pure/types'
import { contrast } from '@/theme/contrast'
import { eventColor } from '@/theme/event-colors'
import { colors, rgb, type ColorScheme } from '@/theme/tokens'
import type { GridSizes } from './sizes'

/** The least text needs against what is behind it, and a graphic. */
const TEXT_CONTRAST = 4.5
const GRAPHIC_CONTRAST = 3

/** Text on an event colour, in both themes, where it can be read; on all stored names it can. */
export const ON_EVENT = '255 255 255'
/** Text where white can't. Dark enough that one of the two reaches 4.5:1 on any fill. */
const ON_LIGHT_EVENT = '5 5 5'

/** The colour of an event's block and bar. */
export function fillOf(event: ScheduleEvent, scheme: ColorScheme): string {
  return eventColor(event, scheme)
}

/** An `rgb(r, g, b)` colour as the triplet `contrast` takes. */
function tripletOf(color: string): string {
  return color.replace(/[^\d,]/g, '').replaceAll(',', ' ')
}

/** The colour of the text and the pin on a block of this colour, as an RGB triplet. */
export function textOn(fill: string): string {
  return contrast(ON_EVENT, tripletOf(fill)) >= TEXT_CONTRAST ? ON_EVENT : ON_LIGHT_EVENT
}

/** The colour of a fixed event's edge: the foreground where that shows on the block. */
export function edgeOn(fill: string, scheme: ColorScheme): string {
  const { foreground } = colors[scheme]
  const shows = contrast(foreground, tripletOf(fill)) >= GRAPHIC_CONTRAST
  return rgb(shows ? foreground : textOn(fill))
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
