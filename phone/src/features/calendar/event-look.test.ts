import { contrast } from '@/theme/contrast'
import { EVENT_COLORS } from '@/theme/event-colors'
import { colors, rgb } from '@/theme/tokens'
import { faceLines, ON_EVENT } from './event-look'
import { SIZES } from './sizes'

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
