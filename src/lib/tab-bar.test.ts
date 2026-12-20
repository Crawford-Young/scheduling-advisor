import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  TAB_BAR_CLEARANCE_VAR,
  TAB_BAR_HEIGHT_REM,
  TAB_BAR_HEIGHT_VAR,
  TOAST_MOBILE_BOTTOM,
} from './tab-bar'

const ROOT = path.resolve(__dirname, '../..')
const GLOBALS_CSS = readFileSync(path.join(ROOT, 'src/app/globals.css'), 'utf8')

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
      /\d(?:\.\d+)?(?:rem|px)\s*\+\s*env\(safe-area-inset-bottom\)/.test(
        readFileSync(file, 'utf8'),
      ),
    )
    expect(copies.map((file) => path.relative(ROOT, file))).toEqual([])
  })

  it('has no second copy in either order, and no stale pixel constant in the e2e specs', () => {
    const files = [...sourceFiles('src'), ...sourceFiles('tests')]
    const copies = files.filter((file) => {
      const text = readFileSync(file, 'utf8')
      return (
        /env\(safe-area-inset-bottom\)\s*\+\s*\d(?:\.\d+)?(?:rem|px)/.test(text) ||
        /TAB_BAR_HEIGHT_PX\s*=\s*\d/.test(text)
      )
    })
    expect(copies.map((file) => path.relative(ROOT, file))).toEqual([])
  })
})
