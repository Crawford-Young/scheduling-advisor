import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { cyUIPreset } from '@crawfordyoung/ui/tailwind'
import { describe, expect, it } from 'vitest'
import tailwindConfig from '../../tailwind.config'

const ROOT = path.resolve(__dirname, '../..')
const APP_SOURCE_DIRS = ['src/components', 'src/app', 'src/lib'] as const

// Every Tailwind utility that takes a colour (ring-offset- is covered by ring-).
const COLOUR_PREFIX =
  '(?:text|bg|border|ring|fill|stroke|outline|divide|from|via|to|shadow|decoration|placeholder|caret|accent)'

// A raw Tailwind palette class (text-green-500, bg-emerald-500/15,
// dark:text-red-400, shadow-blue-500/30, ...). Colour comes from the
// library's semantic tokens instead, whose -text shades are tuned to clear
// 4.5:1 in both themes.
const RAW_PALETTE = new RegExp(
  `\\b${COLOUR_PREFIX}(?:-[a-z]+)?-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|olive|mauve|mist|taupe)-\\d{2,3}\\b`,
)

// An arbitrary colour value (text-[#dc2626], bg-[rgb(...)], shadow-[0_0_0_1px_hsl(...)]),
// which bypasses the tokens, and their tuned -text shades, entirely.
const ARBITRARY_COLOUR = new RegExp(
  `\\b${COLOUR_PREFIX}(?:-[a-z]+)?-\\[[^\\]\\s]*(?:#[0-9a-fA-F]{3,8}|rgba?\\(|hsla?\\(|hwb\\(|(?:ok)?(?:lab|lch)\\(|color(?:-mix)?\\(|light-dark\\()`,
)

// Utilities under a colour prefix whose variable is a size, a position, a
// gradient or a shadow, not a colour (a shadow's own colour needs color:).
const NOT_A_COLOUR =
  '(?:outline-offset|bg-(?:size|position|linear|radial|conic)|border-spacing|divide-[xy])-|(?:text-)?shadow-[[(](?!color:)'

// A colour read straight from a CSS variable (bg-[var(--accent)], text-(--x)).
// The tokens hold bare RGB channels, so a colour token used this way is not a
// valid colour, and any other variable skips the contrast-tuned shades.
const VARIABLE_COLOUR = new RegExp(
  `\\b(?!${NOT_A_COLOUR})${COLOUR_PREFIX}(?:-[a-z]+)?-(?:\\[(?:color:)?var\\(|\\((?:color:)?--)`,
)

// The base destructive tone as a text colour: 3.7:1 on the dark card. Text uses
// text-destructive-text; the base tone stays for fills (bg-destructive).
const BASE_DESTRUCTIVE_TEXT = /\btext-destructive(?![-\w])/

// Allowed: the delete icon's hover tint on /reflections. It colours an icon, not
// text, so it needs 3:1 (non-text contrast), which the base tone clears.
const BASE_DESTRUCTIVE_TEXT_ALLOWED = ['src/components/reflections/conversation-table.tsx'] as const

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .filter((entry) => !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

function offendingLines(pattern: RegExp, allowed: readonly string[] = []): string[] {
  return APP_SOURCE_DIRS.flatMap(sourceFiles)
    .filter((file) => !allowed.includes(path.relative(ROOT, file)))
    .flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          pattern.test(line) ? [`${path.relative(ROOT, file)}:${index + 1}`] : [],
        ),
    )
}

/** A Tailwind colour map as `name` or `name.shade` keys. */
function flatColours(colors: unknown, prefix = ''): Record<string, string> {
  return Object.fromEntries(
    Object.entries(colors as Record<string, unknown>).flatMap(([key, value]) =>
      typeof value === 'string'
        ? [[`${prefix}${key}`, value]]
        : Object.entries(flatColours(value, `${prefix}${key}.`)),
    ),
  )
}

describe('design tokens', () => {
  it.each([
    ['text-green-500', true],
    ['dark:bg-emerald-500/15', true],
    ['shadow-blue-500/30', true],
    ['decoration-rose-400', true],
    ['placeholder-slate-400', true],
    ['caret-amber-500', true],
    ['accent-violet-600', true],
    ['ring-offset-zinc-900', true],
    ['bg-olive-500', true],
    ['text-mauve-400', true],
    ['border-mist-200', true],
    ['fill-taupe-700', true],
    ['text-success-text', false],
    ['bg-accent-subtle', false],
  ])('treats %s as a raw palette class: %s', (className, flagged) => {
    expect(RAW_PALETTE.test(className)).toBe(flagged)
  })

  it.each([
    ['text-[#dc2626]', true],
    ['bg-[rgb(var(--accent))]', true],
    ['border-[rgba(0,0,0,0.1)]', true],
    ['shadow-[0_0_0_1px_hsl(0_0%_0%)]', true],
    ['bg-[color-mix(in_srgb,red,blue)]', true],
    ['text-[lab(50%_40_59)]', true],
    ['text-[oklab(0.6_0.1_0.1)]', true],
    ['text-[lch(50%_70_50)]', true],
    ['text-[hwb(194_0%_0%)]', true],
    ['bg-[color(display-p3_1_0_0)]', true],
    ['text-[light-dark(red,blue)]', true],
    ['scroll-mt-[var(--example-offset)]', false],
    ['text-[13px]', false],
  ])('treats %s as an arbitrary colour value: %s', (className, flagged) => {
    expect(ARBITRARY_COLOUR.test(className)).toBe(flagged)
  })

  it.each([
    ['bg-[var(--accent)]', true],
    ['hover:bg-[color:var(--accent)]', true],
    ['border-t-[var(--example-line)]', true],
    ['text-(--example-tone)', true],
    ['ring-offset-(--example-tone)', true],
    ['text-(color:--example-tone)', true],
    ['shadow-(color:--example-tone)', true],
    ['text-(length:--example-size)', false],
    ['text-[length:var(--example-size)]', false],
    ['shadow-(--example-shadow)', false],
    ['shadow-[var(--example-shadow)]', false],
    ['text-shadow-(--example-shadow)', false],
    ['text-shadow-(color:--example-tone)', true],
    ['outline-offset-(--example-offset)', false],
    ['bg-size-(--example-size)', false],
    ['bg-position-[var(--example-position)]', false],
    ['bg-linear-(--example-gradient)', false],
    ['bg-radial-(--example-gradient)', false],
    ['bg-conic-(--example-gradient)', false],
    ['border-spacing-(--example-gap)', false],
    ['divide-x-(--example-width)', false],
    ['max-md:bottom-(--example-offset)', false],
    ['duration-(--motion-base)', false],
  ])('treats %s as a colour taken straight from a variable: %s', (className, flagged) => {
    expect(VARIABLE_COLOUR.test(className)).toBe(flagged)
  })

  it.each([
    ['text-destructive text-sm', true],
    ['hover:text-destructive', true],
    ['text-destructive-text', false],
    ['text-destructive-foreground', false],
    ['bg-destructive', false],
  ])('treats %s as base destructive text: %s', (className, flagged) => {
    expect(BASE_DESTRUCTIVE_TEXT.test(className)).toBe(flagged)
  })

  it('app source uses no raw palette classes', () => {
    expect(offendingLines(RAW_PALETTE)).toEqual([])
  })

  it('app source uses no arbitrary colour values', () => {
    expect(offendingLines(ARBITRARY_COLOUR)).toEqual([])
  })

  it('app source takes no colour straight from a variable', () => {
    expect(offendingLines(VARIABLE_COLOUR)).toEqual([])
  })

  it('app text never uses the base destructive tone', () => {
    expect(offendingLines(BASE_DESTRUCTIVE_TEXT, BASE_DESTRUCTIVE_TEXT_ALLOWED)).toEqual([])
  })

  it('still needs each allowed exception', () => {
    for (const file of BASE_DESTRUCTIVE_TEXT_ALLOWED) {
      expect(BASE_DESTRUCTIVE_TEXT.test(readFileSync(path.join(ROOT, file), 'utf8'))).toBe(true)
    }
  })

  // The library's components (TokenChip's low/zero states among them) and this
  // app's status text use the tone-as-text utilities, so the app's Tailwind
  // config has to generate them, as the library preset does.
  it.each(['accent', 'success', 'warning', 'destructive', 'info'])(
    'generates the %s-text utility from its token',
    (tone) => {
      const colors = tailwindConfig.theme?.extend?.colors as Record<string, Record<string, string>>
      expect(colors[tone]?.text).toBe(`rgb(var(--${tone}-text) / <alpha-value>)`)
    },
  )

  // Tailwind generates a class only for a colour this config names, so a colour
  // of the library preset that is missing here leaves its components (dialog
  // backdrop, switch thumb, event chips, charts) without that CSS. Flattened to
  // `event.blue` keys, so a failure lists exactly the colours at fault. The
  // app's own extra colours (rating) are held by rating-tokens.test.ts.
  it('names every colour of the library preset, with the same value', () => {
    const preset = flatColours(cyUIPreset.theme?.extend?.colors)
    const app = flatColours(tailwindConfig.theme?.extend?.colors)
    const names = Object.keys(preset)
    expect(names.length).toBeGreaterThan(0)
    expect(Object.fromEntries(names.map((name) => [name, app[name]]))).toEqual(preset)
  })
})
