import { colors, MIN_TOUCH_TARGET, motion, radii, rgb, type ColorToken } from './tokens'

const AA_TEXT = 4.5

function luminance(triplet: string): number {
  const [r = 0, g = 0, b = 0] = triplet.split(' ').map((part) => {
    const channel = Number(part) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (high + 0.05) / (low + 0.05)
}

const TEXT_TOKENS: readonly ColorToken[] = [
  'foreground',
  'muted-foreground',
  'accent-text',
  'destructive-text',
  'success-text',
  'warning-text',
  'info-text',
]
const GROUNDS: readonly ColorToken[] = ['background', 'surface', 'surface-raised']

describe.each(['light', 'dark'] as const)('%s theme', (scheme) => {
  const palette = colors[scheme]

  it.each(TEXT_TOKENS.flatMap((text) => GROUNDS.map((ground) => [text, ground] as const)))(
    '%s on %s meets 4.5:1',
    (text, ground) => {
      expect(contrast(palette[text], palette[ground])).toBeGreaterThanOrEqual(AA_TEXT)
    },
  )

  it('keeps text on the accent fills readable', () => {
    expect(contrast(palette['accent-foreground'], palette.accent)).toBeGreaterThanOrEqual(AA_TEXT)
    expect(
      contrast(palette['accent-subtle-foreground'], palette['accent-subtle']),
    ).toBeGreaterThanOrEqual(AA_TEXT)
  })
})

describe('tokens', () => {
  it('holds the page and text colours of both themes', () => {
    expect(colors.light.background).toBe('255 255 255')
    expect(colors.dark.background).toBe('9 9 11')
    expect(colors.light.foreground).toBe('9 9 11')
    expect(colors.dark.foreground).toBe('250 250 250')
    expect(colors.light.accent).toBe('16 185 129')
    expect(colors.dark.accent).toBe('16 185 129')
  })

  it('has the radii, motion steps and smallest touch target', () => {
    expect(Object.values(radii)).toEqual([4, 8, 12, 16])
    expect(Object.values(motion)).toEqual([100, 150, 250, 400, 600])
    expect(MIN_TOUCH_TARGET).toBe(44)
  })

  it('turns a triplet into a colour React Native reads', () => {
    expect(rgb('9 9 11')).toBe('rgb(9, 9, 11)')
  })
})
