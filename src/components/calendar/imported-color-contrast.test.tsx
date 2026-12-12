import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CalendarEventChip } from '@/lib/ui'
import { googleCalendarColor, importedEventColor } from '@/lib/google-import'

// #674 part C: an imported event's chip is painted in its Google calendar's
// colour, and its text must pass WCAG AA (4.5:1) on every colour Google
// offers. The REAL library chip renders each one; the ratio is computed from
// the inline style it sets, so a library change to its text pick fails here.

/** Google's calendarList palette: the 24 legacy `colorId` backgrounds (colors.get). */
const LEGACY_PALETTE = [
  '#ac725e',
  '#d06b64',
  '#f83a22',
  '#fa573c',
  '#ff7537',
  '#ffad46',
  '#42d692',
  '#16a765',
  '#7bd148',
  '#b3dc6c',
  '#fbe983',
  '#fad165',
  '#92e1c0',
  '#9fe1e7',
  '#9fc6e7',
  '#4986e7',
  '#9a9cff',
  '#b99aff',
  '#c2c2c2',
  '#cabdbf',
  '#cca6ac',
  '#f691b2',
  '#cd74e6',
  '#a47ae2',
] as const

/** The calendar colours Google Calendar's own picker offers today. */
const MODERN_PALETTE = [
  '#ad1457',
  '#d81b60',
  '#d50000',
  '#e67c73',
  '#f4511e',
  '#ef6c00',
  '#f09300',
  '#f6bf26',
  '#e4c441',
  '#c0ca33',
  '#7cb342',
  '#33b679',
  '#0b8043',
  '#009688',
  '#039be5',
  '#4285f4',
  '#3f51b5',
  '#7986cb',
  '#b39ddb',
  '#9e69af',
  '#8e24aa',
  '#a79b8e',
  '#616161',
  '#795548',
] as const

/** WCAG 2.x AA for normal text. */
const AA_NORMAL_TEXT = 4.5
const CHANNEL_MAX = 255
/** sRGB linearisation (WCAG 2.x relative luminance). */
const SRGB_KNEE = 0.03928
const SRGB_LOW_DIVISOR = 12.92
const SRGB_OFFSET = 0.055
const SRGB_SCALE = 1.055
const SRGB_GAMMA = 2.4
const LUMA_R = 0.2126
const LUMA_G = 0.7152
const LUMA_B = 0.0722
const CONTRAST_OFFSET = 0.05
const HEX_RADIX = 16

type Rgb = readonly [number, number, number]

/** A CSS colour as the DOM reports it: `#rrggbb` or `rgb(r, g, b)`. */
function parseCssColor(value: string): Rgb {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value)
  if (hex) {
    return [
      parseInt(hex[1]!, HEX_RADIX),
      parseInt(hex[2]!, HEX_RADIX),
      parseInt(hex[3]!, HEX_RADIX),
    ]
  }
  const rgb = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(value)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  throw new Error(`not a colour: ${value}`)
}

function luminance([r, g, b]: Rgb): number {
  const [lr, lg, lb] = [r, g, b].map((channel) => {
    const c = channel / CHANNEL_MAX
    return c <= SRGB_KNEE ? c / SRGB_LOW_DIVISOR : ((c + SRGB_OFFSET) / SRGB_SCALE) ** SRGB_GAMMA
  })
  return LUMA_R * lr! + LUMA_G * lg! + LUMA_B * lb!
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + CONTRAST_OFFSET) / (lo! + CONTRAST_OFFSET)
}

/** The element the chip paints the custom colour on (its inline background). */
function paintedOf(container: HTMLElement): HTMLElement {
  const painted = Array.from(container.querySelectorAll<HTMLElement>('[style]')).filter(
    (el) => el.style.backgroundColor !== '',
  )
  expect(painted).toHaveLength(1)
  return painted[0]!
}

const HOUR_EVENT = { start: '2027-01-05T09:00:00.000Z', end: '2027-01-05T10:00:00.000Z' }
const SHORT_EVENT = { start: '2027-01-05T09:00:00.000Z', end: '2027-01-05T09:15:00.000Z' }
const CHIP_HEIGHT_PX = 48

describe('imported event chips over Google’s calendar palette', () => {
  it.each([...LEGACY_PALETTE, ...MODERN_PALETTE])(
    'a chip painted %s keeps its text at 4.5:1 or more',
    (googleHex) => {
      // The path a stored colour takes to the chip: stored, read, mapped.
      const stored = googleCalendarColor(googleHex.toUpperCase())
      const colorHex = importedEventColor(
        { id: 'evt-imported', seriesId: null, color: null },
        { events: new Map([['evt-imported', stored!]]), series: new Map() },
      )
      expect(colorHex).toBe(googleHex)

      for (const times of [HOUR_EVENT, SHORT_EVENT]) {
        const { container, unmount } = render(
          <CalendarEventChip
            event={{ id: 'evt-imported', title: 'Team A at Team B', colorHex: colorHex!, ...times }}
            style={{ top: 0, height: CHIP_HEIGHT_PX }}
          />,
        )
        const painted = paintedOf(container)
        const background = parseCssColor(painted.style.backgroundColor)
        expect(background).toEqual(parseCssColor(googleHex))
        const text = parseCssColor(painted.style.color)
        expect(contrast(background, text)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT)
        // Nothing inside sets a colour of its own over the chip's text colour.
        const recoloured = Array.from(painted.querySelectorAll<HTMLElement>('[style]')).filter(
          (el) => el.style.color !== '',
        )
        expect(recoloured).toEqual([])
        unmount()
      }
    },
  )
})
