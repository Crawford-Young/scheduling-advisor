import type { ScheduleEvent } from '@/pure/types'

import { contrast } from './contrast'
import { colors, rgb, type ColorScheme } from './tokens'

/** The least a bar or a dot needs against the page. */
const GRAPHIC_CONTRAST = 3
const MIX_STEPS = 20
const HEX_COLOR = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i

/**
 * The colours an event can be stored with, by the names the web app uses. They stand at 3:1 or
 * more against the page in both themes, so one value serves both.
 */
export const EVENT_COLORS = {
  default: '0 122 85',
  blue: '21 93 252',
  violet: '127 34 254',
  green: '0 130 54',
  red: '231 0 11',
  amber: '187 77 0',
  pink: '230 0 118',
  cyan: '0 117 149',
  indigo: '79 57 246',
  teal: '0 120 111',
  orange: '202 53 0',
  rose: '236 0 63',
  sky: '0 105 168',
  fuchsia: '168 0 183',
  lime: '73 125 0',
} as const

function isKnown(name: string): name is keyof typeof EVENT_COLORS {
  return Object.hasOwn(EVENT_COLORS, name)
}

/** A calendar's own colour, mixed towards the foreground until it stands out from the page. */
function legible(channels: readonly number[], scheme: ColorScheme): string {
  const { background, foreground } = colors[scheme]
  const towards = foreground.split(' ').map(Number)
  let mixed = channels.join(' ')
  for (let step = 1; contrast(mixed, background) < GRAPHIC_CONTRAST; step += 1) {
    const share = step / MIX_STEPS
    mixed = channels
      .map((channel, index) => Math.round(channel + (towards[index]! - channel) * share))
      .join(' ')
  }
  return rgb(mixed)
}

/**
 * The colour to draw an event in: its calendar's when that is a `#rrggbb` value, else its stored
 * name, else the default, which also stands for a name this version doesn't know.
 */
export function eventColor(
  { color, colorHex }: Pick<ScheduleEvent, 'color' | 'colorHex'>,
  scheme: ColorScheme,
): string {
  const hex = colorHex === null ? null : HEX_COLOR.exec(colorHex)
  if (hex !== null) {
    return legible(
      hex.slice(1).map((pair) => parseInt(pair, 16)),
      scheme,
    )
  }
  return rgb(EVENT_COLORS[color !== null && isKnown(color) ? color : 'default'])
}
