import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import tailwindConfig from '../../tailwind.config'
import { DAY_RATINGS } from '@/lib/day-rating'

// cybond-specs#34: five rating colours, muted red to calm green, in both themes.
// Text drawn on a fill (the rating's number) needs 4.5:1 (WCAG 1.4.3); the fill
// itself is a non-text mark (a heatmap cell, a chosen rating) and needs 3:1
// against the page and card it sits on (WCAG 1.4.11).

const ROOT = path.resolve(__dirname, '../..')
const APP_CSS = readFileSync(path.join(ROOT, 'src/app/globals.css'), 'utf8')
const LIBRARY_CSS = readFileSync(
  path.join(ROOT, 'node_modules/@crawfordyoung/ui/dist/styles.css'),
  'utf8',
)

const TEXT_CONTRAST = 4.5
const NON_TEXT_CONTRAST = 3
// "Not rated" is a neutral grey and every rating fill a clear hue, so the two
// never read as each other: the spread between a colour's highest and lowest
// channel.
const NEUTRAL_SPREAD = 10
const CHROMATIC_SPREAD = 50

type Rgb = readonly [number, number, number]
type Theme = 'light' | 'dark'

const THEME_SELECTOR: Readonly<Record<Theme, string>> = { light: ':root', dark: '.dark' }

/** Every `--name: r g b;` declared in the blocks opened by `selector {`. */
function tokens(css: string, selector: string): Map<string, Rgb> {
  const found = new Map<string, Rgb>()
  const escaped = selector.replace(/[.]/g, '\\.')
  for (const block of css.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'g'))) {
    for (const [, name, r, g, b] of block[1]!.matchAll(
      /--([\w-]+):\s*(\d+)\s+(\d+)\s+(\d+)\s*;/g,
    )) {
      found.set(name!, [Number(r), Number(g), Number(b)])
    }
  }
  return found
}

function channel(value: number): number {
  const c = value / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}

function spread(rgb: Rgb): number {
  return Math.max(...rgb) - Math.min(...rgb)
}

function token(map: Map<string, Rgb>, name: string): Rgb {
  const value = map.get(name)
  if (value === undefined) throw new Error(`missing --${name}`)
  return value
}

describe('contrast()', () => {
  it('matches the WCAG reference values', () => {
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5)
    expect(contrast([118, 118, 118], [255, 255, 255])).toBeCloseTo(4.54, 2)
  })
})

describe.each(['light', 'dark'] as const)('rating tokens, %s theme', (theme) => {
  const app = tokens(APP_CSS, THEME_SELECTOR[theme])
  const library = tokens(LIBRARY_CSS, THEME_SELECTOR[theme])
  const page = token(library, 'background')
  const card = token(library, 'surface')

  it.each(DAY_RATINGS)('rating %i: its foreground reads on its fill at 4.5:1', (rating) => {
    const fill = token(app, `rating-${rating}`)
    const text = token(app, `rating-${rating}-foreground`)
    expect(contrast(fill, text)).toBeGreaterThanOrEqual(TEXT_CONTRAST)
  })

  it.each(DAY_RATINGS)('rating %i: its fill stands out from page and card at 3:1', (rating) => {
    const fill = token(app, `rating-${rating}`)
    expect(contrast(fill, page)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST)
    expect(contrast(fill, card)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST)
  })

  it('not rated: its grey stands out from page and card at 3:1', () => {
    const grey = token(app, 'rating-none')
    expect(contrast(grey, page)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST)
    expect(contrast(grey, card)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST)
  })

  it('not rated: a neutral grey, never one of the five hues', () => {
    expect(spread(token(app, 'rating-none'))).toBeLessThanOrEqual(NEUTRAL_SPREAD)
    for (const rating of DAY_RATINGS) {
      expect(spread(token(app, `rating-${rating}`))).toBeGreaterThanOrEqual(CHROMATIC_SPREAD)
    }
  })

  it('ahead: the muted-foreground outline stands out from page and card at 3:1', () => {
    const outline = token(library, 'muted-foreground')
    expect(contrast(outline, page)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST)
    expect(contrast(outline, card)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST)
  })

  it('runs from a red to a green (hue order, low to high)', () => {
    const [r1, g1] = token(app, 'rating-1')
    const [r5, g5] = token(app, 'rating-5')
    expect(r1).toBeGreaterThan(g1)
    expect(g5).toBeGreaterThan(r5)
  })
})

describe('Tailwind theme', () => {
  it.each(DAY_RATINGS)('exposes rating-%i and its foreground from the CSS variables', (rating) => {
    const colors = tailwindConfig.theme?.extend?.colors as Record<string, Record<string, string>>
    expect(colors.rating?.[String(rating)]).toBe(`rgb(var(--rating-${rating}) / <alpha-value>)`)
    expect(colors.rating?.[`${rating}-foreground`]).toBe(
      `rgb(var(--rating-${rating}-foreground) / <alpha-value>)`,
    )
  })

  it('exposes rating-none from its CSS variable', () => {
    const colors = tailwindConfig.theme?.extend?.colors as Record<string, Record<string, string>>
    expect(colors.rating?.none).toBe('rgb(var(--rating-none) / <alpha-value>)')
  })
})
