import { rgb } from './tokens'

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

/** The colour of a stored name; the default for none and for a name this version doesn't know. */
export function eventColor(name: string | null): string {
  return rgb(EVENT_COLORS[name !== null && isKnown(name) ? name : 'default'])
}
