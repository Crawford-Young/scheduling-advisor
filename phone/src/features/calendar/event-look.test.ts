import { contrast } from '@/theme/contrast'
import { EVENT_COLORS } from '@/theme/event-colors'
import { colors, rgb } from '@/theme/tokens'
import { faceLines, fillOf, ON_EVENT, textOn } from './event-look'
import { SIZES } from './sizes'
import { at, makeEvent } from './testing'

const AA_TEXT = 4.5
const AA_GRAPHIC = 3
const NAMES = Object.keys(EVENT_COLORS) as (keyof typeof EVENT_COLORS)[]

describe.each(['light', 'dark'] as const)('a block in %s', (scheme) => {
  it.each(NAMES)('in %s can be read and stands out', (name) => {
    const fill = EVENT_COLORS[name]
    expect(contrast(ON_EVENT, fill)).toBeGreaterThanOrEqual(AA_TEXT)
    expect(contrast(fill, colors[scheme].background)).toBeGreaterThanOrEqual(AA_GRAPHIC)
    // The edge of a fixed event, against its own fill.
    expect(contrast(colors[scheme].foreground, fill)).toBeGreaterThanOrEqual(AA_GRAPHIC)
  })
})

const triplet = (css: string): string => css.match(/\d+/g)!.join(' ')
const colored = (color: string | null, colorHex: string | null): ReturnType<typeof makeEvent> =>
  makeEvent('Swim', at('17:00'), at('18:00'), { color, colorHex })

describe.each(['light', 'dark'] as const)('text on a block in %s', (scheme) => {
  it.each([
    ['a light calendar colour', colored(null, '#f6bf26')],
    ['a dark calendar colour', colored(null, '#d50000')],
    ['a stored name', colored('amber', null)],
  ])('can be read on %s', (_, event) => {
    const fill = fillOf(event, scheme)

    expect(contrast(textOn(fill), triplet(fill))).toBeGreaterThanOrEqual(AA_TEXT)
  })

  it('stays white on every stored name', () => {
    for (const name of NAMES) {
      expect(textOn(fillOf(colored(name, null), scheme))).toBe(ON_EVENT)
    }
  })

  it('is white on a calendar colour that carries it', () => {
    expect(textOn(fillOf(colored(null, '#d50000'), scheme))).toBe(ON_EVENT)
  })

  it('can be read on any fill', () => {
    for (let level = 0; level <= 255; level += 1) {
      const fill = `rgb(${level}, ${level}, ${level})`
      expect(contrast(textOn(fill), triplet(fill))).toBeGreaterThanOrEqual(AA_TEXT)
    }
  })
})

it('is near black on a light calendar colour in the dark theme', () => {
  expect(textOn(fillOf(colored(null, '#f6bf26'), 'dark'))).not.toBe(ON_EVENT)
})

it('is written as a colour', () => {
  expect(rgb(ON_EVENT)).toBe('rgb(255, 255, 255)')
})

describe('faceLines', () => {
  it('gives a tall block in Day its second line', () => {
    expect(faceLines(SIZES.day, 54, 1)).toMatchObject({ title: 1, sub: true })
    expect(faceLines(SIZES.day, 110, 1)).toMatchObject({ title: 4, sub: true })
  })

  it('gives a low one its title alone, no larger than it fits', () => {
    expect(faceLines(SIZES.day, 26, 1)).toMatchObject({ title: 1, sub: false })
    const { titleScale } = faceLines(SIZES.day, 26, 2)
    expect(titleScale * SIZES.day.title.lineHeight).toBeLessThanOrEqual(26)
    expect(titleScale).toBeGreaterThan(1)
  })

  it('never makes text smaller than its size', () => {
    expect(faceLines(SIZES.week, 10, 1).titleScale).toBe(1)
  })

  it('fits fewer lines when text is larger, up to what the view allows', () => {
    expect(faceLines(SIZES['three-days'], 73, 1).title).toBe(4)
    expect(faceLines(SIZES['three-days'], 73, 1.6).title).toBe(2)
    expect(faceLines(SIZES['three-days'], 73, 3).title).toBe(2)
    expect(faceLines(SIZES['three-days'], 73, 1).sub).toBe(false)
  })
})
