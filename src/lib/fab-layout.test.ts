import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  FAB_GAP_REM,
  FAB_INSET_REM,
  FAB_SIZE_REM,
  FAB_TOP_CLEARANCE_VAR,
  TOPBAR_HEIGHT_REM,
  remToPx,
} from './fab-layout'
import { SHELL_BOTTOM_PADDING_CLASS } from './shell-padding'

const ROOT = path.resolve(__dirname, '../..')
const GLOBALS_CSS = readFileSync(path.join(ROOT, 'src/app/globals.css'), 'utf8')
const APP_LAYOUT = readFileSync(path.join(ROOT, 'src/app/(app)/layout.tsx'), 'utf8')
const HOOK = readFileSync(path.join(ROOT, 'src/components/chat/use-fab-position.ts'), 'utf8')
// Tailwind's spacing unit: `h-12` is 12 * 0.25rem.
const TAILWIND_UNIT_REM = 0.25

function declarations(name: string): string[] {
  const pattern = new RegExp(`${name}\\s*:\\s*([^;]+);`, 'g')
  return [...GLOBALS_CSS.matchAll(pattern)].map((match) =>
    (match[1] ?? '').replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim(),
  )
}

describe('the fab and top bar sizes, defined once', () => {
  it('converts rem to px at the 16px root', () => {
    expect(remToPx(FAB_SIZE_REM)).toBe(56)
    expect(remToPx(FAB_INSET_REM)).toBe(24)
    expect(remToPx(TOPBAR_HEIGHT_REM)).toBe(48)
  })

  it('declares each size in globals.css with the same rem value, once', () => {
    expect(declarations('--topbar-height')).toEqual([`${TOPBAR_HEIGHT_REM}rem`])
    expect(declarations('--fab-size')).toEqual([`${FAB_SIZE_REM}rem`])
    expect(declarations('--fab-inset')).toEqual([`${FAB_INSET_REM}rem`])
    expect(declarations('--fab-gap')).toEqual([`${FAB_GAP_REM}rem`])
  })

  it('builds the fab clearance from those sizes plus the safe-area inset', () => {
    expect(declarations('--fab-clearance')).toEqual([
      'calc(var(--fab-size) + var(--fab-inset) + var(--fab-gap) + env(safe-area-inset-bottom))',
    ])
  })

  it('names the top clearance the hook publishes, and the details column reads', () => {
    expect(FAB_TOP_CLEARANCE_VAR).toBe('--fab-top-clearance')
  })

  it('gives the shell a bottom padding equal to the sizes without the inset', () => {
    const units = Number(/pb-(\d+)/.exec(SHELL_BOTTOM_PADDING_CLASS)?.[1])
    expect(units * TAILWIND_UNIT_REM).toBe(FAB_SIZE_REM + FAB_INSET_REM + FAB_GAP_REM)
  })

  it('gives the (app) header the top bar height', () => {
    const units = Number(/<header className="[^"]*\bh-(\d+)\b/.exec(APP_LAYOUT)?.[1])
    expect(units * TAILWIND_UNIT_REM).toBe(TOPBAR_HEIGHT_REM)
  })

  it('leaves the hook no size literal of its own', () => {
    expect(HOOK).not.toMatch(/(?:=|\()\s*(?:48|56|24)\b/)
  })
})

describe('the page-fill flex chain', () => {
  // StaggerReveal wraps every child in its own element, so the marked root sits an unknown number
  // of wrappers under `[data-app-content]`: the chain must select every ancestor, not one level.
  const selectors = [...GLOBALS_CSS.matchAll(/([^{}]+)\{[^}]*display:\s*flex[^}]*\}/g)].flatMap(
    (match) =>
      (match[1] ?? '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split(',')
        .map((s) => s.trim()),
  )

  it('flexes every ancestor of the marked root below the content wrapper, at any depth', () => {
    expect(selectors).toContain('[data-app-content] :has([data-page-fill])')
  })

  it('flexes the content wrapper and the marked root itself', () => {
    expect(selectors).toContain('[data-app-content]:has([data-page-fill])')
    expect(selectors).toContain('[data-page-fill]')
  })

  it('never flexes a page that carries no mark', () => {
    const chain = selectors.filter((selector) => selector.startsWith('[data-app-content]'))
    expect(chain.length).toBeGreaterThan(0)
    for (const selector of chain) expect(selector).toContain(':has([data-page-fill])')
  })

  it('grows every ancestor below the content wrapper and the marked root to fill main', () => {
    const growing = [...GLOBALS_CSS.matchAll(/([^{}]+)\{[^}]*flex:\s*1 0 auto[^}]*\}/g)].flatMap(
      (match) =>
        (match[1] ?? '')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .split(',')
          .map((s) => s.trim()),
    )
    expect(growing).toContain('[data-app-content] :has([data-page-fill])')
    expect(growing).toContain('[data-page-fill]')
  })

  it('does not hard-code one wrapper level', () => {
    expect(selectors.join(' ')).not.toContain('> :has(')
  })
})
