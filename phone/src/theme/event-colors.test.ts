import { contrast } from './contrast'
import { EVENT_COLORS, eventColor } from './event-colors'
import { colors, rgb } from './tokens'

/** The least a graphic needs against what is behind it. */
const AA_GRAPHIC = 3
const named = (color: string | null): { color: string | null; colorHex: null } => ({
  color,
  colorHex: null,
})
const NAMES = Object.keys(EVENT_COLORS) as (keyof typeof EVENT_COLORS)[]

describe.each(['light', 'dark'] as const)('event colours in %s', (scheme) => {
  it.each(NAMES)('%s stands out from the page', (name) => {
    expect(contrast(EVENT_COLORS[name], colors[scheme].background)).toBeGreaterThanOrEqual(
      AA_GRAPHIC,
    )
  })
})

it('gives each stored name its own colour', () => {
  expect(new Set(NAMES.map((color) => eventColor(named(color), 'dark'))).size).toBe(NAMES.length)
  expect(NAMES).toEqual(expect.arrayContaining(['blue', 'violet', 'green', 'amber', 'rose']))
})

it.each([null, 'mauve', 'toString'])('takes the default for %s', (name) => {
  expect(eventColor(named(name), 'light')).toBe(rgb(EVENT_COLORS.default))
})

const triplet = (css: string): string => css.replace(/^rgb\(|\)$|,/g, '')

it('draws the calendar colour before the name', () => {
  expect(eventColor({ color: 'blue', colorHex: '#D50000' }, 'light')).toBe('rgb(213, 0, 0)')
})

it.each(['', 'd50000', '#d5000', '#d500000', '#gg0000', 'red'])(
  'falls back to the name for the colour "%s"',
  (colorHex) => {
    expect(eventColor({ color: 'blue', colorHex }, 'light')).toBe(rgb(EVENT_COLORS.blue))
    expect(eventColor({ color: null, colorHex }, 'light')).toBe(rgb(EVENT_COLORS.default))
  },
)

describe.each(['light', 'dark'] as const)('calendar colours in %s', (scheme) => {
  const drawn = (colorHex: string): number =>
    contrast(triplet(eventColor({ color: null, colorHex }, scheme)), colors[scheme].background)

  it.each(['#000000', '#0b0b10', '#ffffff', '#fff5ba', '#7986cb'])(
    '%s stands out from the page',
    (colorHex) => {
      expect(drawn(colorHex)).toBeGreaterThanOrEqual(AA_GRAPHIC)
    },
  )

  it('is mixed no further than it has to be', () => {
    expect(drawn(scheme === 'light' ? '#fff5ba' : '#0b0b10')).toBeLessThan(AA_GRAPHIC + 0.5)
  })
})
