import { contrast } from './contrast'
import { EVENT_COLORS, eventColor } from './event-colors'
import { colors, rgb } from './tokens'

/** The least a graphic needs against what is behind it. */
const AA_GRAPHIC = 3
const NAMES = Object.keys(EVENT_COLORS) as (keyof typeof EVENT_COLORS)[]

describe.each(['light', 'dark'] as const)('event colours in %s', (scheme) => {
  it.each(NAMES)('%s stands out from the page', (name) => {
    expect(contrast(EVENT_COLORS[name], colors[scheme].background)).toBeGreaterThanOrEqual(
      AA_GRAPHIC,
    )
  })
})

it('gives each stored name its own colour', () => {
  expect(new Set(NAMES.map(eventColor)).size).toBe(NAMES.length)
  expect(NAMES).toEqual(expect.arrayContaining(['blue', 'violet', 'green', 'amber', 'rose']))
})

it.each([null, 'mauve', 'toString'])('takes the default for %s', (name) => {
  expect(eventColor(name)).toBe(rgb(EVENT_COLORS.default))
})
