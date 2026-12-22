import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The chat panel, the Cy fab and the phone tab bar float over every app route.
// A view transition paints its groups in the top layer above the whole document,
// so a floating surface left inside the root snapshot is painted over by a route
// skeleton (exit) or the arriving page (enter). Each needs its own group, raised
// with a z-index: groups that exist only in the new page are appended on top.

const CSS = readFileSync(path.resolve(__dirname, '../../src/app/globals.css'), 'utf8')

const SURFACES = ['cy-tab-bar', 'cy-chat-fab', 'cy-chat-panel'] as const

// Innermost rules only, each with its selector list split on commas.
const RULES = [...CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  ([, selectors, body]) => ({ selectors: selectors!.split(',').map((s) => s.trim()), body }),
)

function declarations(selector: string): string {
  return RULES.filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.body)
    .join('\n')
}

function groupZIndex(name: string): number {
  const match = /z-index:\s*(\d+)/.exec(declarations(`::view-transition-group(${name})`))
  return match ? Number(match[1]) : 0
}

describe('floating app surfaces during a view transition', () => {
  it.each(SURFACES)('%s is its own view-transition group', (name) => {
    expect(declarations(`.vt-${name}`)).toContain(`view-transition-name: ${name};`)
  })

  it.each(SURFACES)('%s shows the live surface with no animation', (name) => {
    expect(declarations(`::view-transition-group(${name})`)).toContain('animation: none;')
    expect(declarations(`::view-transition-old(${name})`)).toContain('display: none;')
    expect(declarations(`::view-transition-new(${name})`)).toContain('animation: none;')
  })

  // The splash handoff is a view transition too: a named surface would paint at
  // full opacity over the fading splash.
  it.each(SURFACES)('%s has no group of its own during the splash handoff', (name) => {
    expect(declarations(`[data-brand-handoff] .vt-${name}`)).toContain(
      'view-transition-name: none;',
    )
  })

  it('stacks the chat panel over the fab, the fab over the tab bar, all over pages', () => {
    const [tabBar, fab, panel] = SURFACES.map(groupZIndex)
    expect(tabBar).toBeGreaterThan(0)
    expect(fab).toBeGreaterThan(tabBar!)
    expect(panel).toBeGreaterThan(fab!)
  })
})
