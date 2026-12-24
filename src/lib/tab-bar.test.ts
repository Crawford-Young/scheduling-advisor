import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  TAB_BAR_CLEARANCE_VAR,
  TAB_BAR_HEIGHT_REM,
  TAB_BAR_HEIGHT_VAR,
  TOAST_DESKTOP_BOTTOM,
  TOAST_MOBILE_BOTTOM,
} from './tab-bar'

const ROOT = path.resolve(__dirname, '../..')
const GLOBALS_CSS = readFileSync(path.join(ROOT, 'src/app/globals.css'), 'utf8')

// A literal rem/px length on either side of the home-indicator inset, in CSS or in a
// Tailwind arbitrary value (underscores for spaces), with + or - and any decimal form.
const LENGTH = String.raw`(?:\d+(?:\.\d+)?|\.\d+)(?:rem|px)`
const INSET = String.raw`env\(safe-area-inset-bottom(?:\s*,[^)]*)?\)`
const JOIN = String.raw`[\s_]*[+-][\s_]*`
const HEIGHT_COPY_PATTERNS = [
  new RegExp(`${LENGTH}${JOIN}${INSET}`),
  new RegExp(`${INSET}${JOIN}${LENGTH}`),
]
// A numeric constant named for the tab bar (the old `TAB_BAR_HEIGHT_PX = 64`).
const STALE_BAR_CONSTANT = /\bTAB_?BAR(?!\w*REM)\w*\s*=\s*\d/i

// A form control whose class list sets a text size above 16px on a phone.
const LARGE_CONTROL_TEXT =
  /<(?:Input|Textarea|input|textarea|select)\b[^>]*(?<![\w:-])(?:max-md:)?text-(?:lg|xl|[2-9]xl|\[(?:1[7-9]|[2-9]\d)px\])(?![\w-])/

function declarations(name: string): string[] {
  const pattern = new RegExp(`${name}\\s*:\\s*([^;]+);`, 'g')
  return [...GLOBALS_CSS.matchAll(pattern)].map((match) => (match[1] ?? '').trim())
}

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(tsx?|css)$/.test(entry.name))
    .filter((entry) => !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

describe('desktop toasts and the reminder card', () => {
  // The gap this makes is measured in a browser by session-reminders.spec.ts.
  it('rests toasts 24px up, or 0.5rem above the card while it shows', () => {
    expect(TOAST_DESKTOP_BOTTOM).toBe('max(24px, calc(var(--reminder-dock-top, 0px) + 0.5rem))')
  })

  it('keeps toasts above the card from 601px to 767px too, and above the bar without one', () => {
    // There the card uses the phone dock and toasts take the offset below.
    const block = /@media \(600px < width < 48rem\)\s*\{([^}]*\{[^}]*\}[^}]*)\}/.exec(GLOBALS_CSS)
    const bottom = /\bbottom:\s*([^;}]+)/.exec(block?.[1] ?? '')?.[1] ?? ''
    expect(bottom.trim()).toBe(
      'max(var(--mobile-offset-bottom), calc(var(--reminder-dock-top, 0px) + 0.5rem))',
    )
  })
})

describe('toasts over a form sheet', () => {
  // event-editor-sheet.spec.ts measures the gap over the Save button in a browser.
  it('rest above its footer at every width, and above the reminder card on a desktop', () => {
    const rule =
      /body:has\(\[data-form-sheet\]\) \[data-sonner-toaster\]\[data-y-position='bottom'\]\[data-x-position\] \{\s*bottom: ([^;]+);/g
    expect([...GLOBALS_CSS.matchAll(rule)].map((match) => match[1])).toEqual([
      'calc(var(--form-sheet-footer) + env(safe-area-inset-bottom))',
      'max(var(--form-sheet-footer), calc(var(--reminder-dock-top, 0px) + 0.5rem))',
    ])
  })
})

describe('the phone tab bar height', () => {
  it('names its two custom properties', () => {
    expect(TAB_BAR_HEIGHT_VAR).toBe('--tab-bar-height')
    expect(TAB_BAR_CLEARANCE_VAR).toBe('--tab-bar-clearance')
  })

  it('is defined once in globals.css, in rem, so it grows with the reader font size', () => {
    const values = declarations(TAB_BAR_HEIGHT_VAR)
    expect(values).toHaveLength(1)
    expect(values[0]).toMatch(/^\d+(\.\d+)?rem$/)
  })

  it('exports the same rem value for specs that measure the bar', () => {
    expect(declarations(TAB_BAR_HEIGHT_VAR)).toEqual([`${TAB_BAR_HEIGHT_REM}rem`])
  })

  it('derives the clearance from that height plus the home-indicator inset', () => {
    expect(declarations(TAB_BAR_CLEARANCE_VAR)).toEqual([
      `calc(var(${TAB_BAR_HEIGHT_VAR}) + env(safe-area-inset-bottom))`,
    ])
  })

  it('lifts phone toasts by the clearance and a 0.5rem gap', () => {
    expect(TOAST_MOBILE_BOTTOM).toBe(`calc(var(${TAB_BAR_CLEARANCE_VAR}) + 0.5rem)`)
  })

  it('has no second copy: nothing in src adds a literal height to the safe-area inset', () => {
    const copies = sourceFiles('src').filter((file) =>
      HEIGHT_COPY_PATTERNS.some((pattern) => pattern.test(readFileSync(file, 'utf8'))),
    )
    expect(copies.map((file) => path.relative(ROOT, file))).toEqual([])
  })

  it('has no second copy in either order, and no stale pixel constant in the e2e specs', () => {
    const files = [...sourceFiles('src'), ...sourceFiles('tests')]
    const copies = files.filter((file) => {
      const text = readFileSync(file, 'utf8')
      return (
        HEIGHT_COPY_PATTERNS.some((pattern) => pattern.test(text)) || STALE_BAR_CONSTANT.test(text)
      )
    })
    expect(copies.map((file) => path.relative(ROOT, file))).toEqual([])
  })

  it.each([
    'calc(4rem + env(safe-area-inset-bottom))',
    'pb-[calc(4rem+env(safe-area-inset-bottom))]',
    'pb-[calc(4rem_+_env(safe-area-inset-bottom))]',
    'calc(env(safe-area-inset-bottom) + 64px)',
    'calc(env(safe-area-inset-bottom)_+_.5rem)',
    'max(4rem, 56px + env(safe-area-inset-bottom))',
    'calc(env(safe-area-inset-bottom) - 4rem)',
    'calc(4rem + env(safe-area-inset-bottom, 0px))',
  ])('the copy guard catches %s', (sample) => {
    expect(HEIGHT_COPY_PATTERNS.some((pattern) => pattern.test(sample))).toBe(true)
  })

  it.each(['const TAB_BAR_HEIGHT = 64', 'const TAB_BAR_PX = 64', 'const TABBAR_H = 56'])(
    'the stale-constant guard catches %s',
    (sample) => {
      expect(STALE_BAR_CONSTANT.test(sample)).toBe(true)
    },
  )

  it('lifts toasts clear of the bar across its whole 0-767px range, not only to 600px', () => {
    // Sonner swaps to its `--mobile-offset-*` vars at max-width 600px; the bar shows to
    // 48rem. Between the two the app re-applies the mobile bottom offset, with one attribute more
    // than Sonner's own (0,2,0) rule so it wins whatever the stylesheet order.
    const block = /@media \(600px < width < 48rem\)\s*\{([^}]*\{[^}]*\}[^}]*)\}/.exec(GLOBALS_CSS)
    expect(block?.[1]).toMatch(
      /\[data-sonner-toaster\]\[data-y-position=['"]?bottom['"]?\]\[data-x-position\]\s*\{\s*bottom:[^;}]*var\(--mobile-offset-bottom\)[^;}]*;?\s*\}/,
    )
  })

  it.each([
    ['<Input className="text-lg" />', true],
    ['<textarea className="w-full max-md:text-xl" />', true],
    ['<Input className="text-[20px]" />', true],
    ['<Input className="md:text-lg" />', false],
    ['<Input className="sm:text-[20px] text-sm" />', false],
    ['<Input className="text-base text-[16px]" />', false],
  ])('the large-control guard reads %s as %s', (sample, flagged) => {
    expect(LARGE_CONTROL_TEXT.test(sample)).toBe(flagged)
  })

  it('never lets a text-lg or larger class on a form control meet the 16px phone rule', () => {
    // The unlayered phone rule sets `font-size: max(1rem, 16px)` on every control, which
    // would SHRINK a larger utility size on a phone: none exists today, and none may be
    // added. Only unprefixed and `max-md:` sizes reach a phone; `md:text-lg` does not.
    const offenders = sourceFiles('src').filter((file) =>
      LARGE_CONTROL_TEXT.test(readFileSync(file, 'utf8')),
    )
    expect(offenders.map((file) => path.relative(ROOT, file))).toEqual([])
  })
})
