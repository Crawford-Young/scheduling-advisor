import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { IntroSplash } from '@/components/splash/intro-splash'
import { SplashAnimationClient } from '@/components/splash/splash-animation-client'
import { SplashProvider } from '@/components/splash/splash-provider'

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

  it('stacks the chat panel over the fab, the fab over the tab bar, all over pages', () => {
    const [tabBar, fab, panel] = SURFACES.map(groupZIndex)
    expect(tabBar).toBeGreaterThan(0)
    expect(fab).toBeGreaterThan(tabBar!)
    expect(panel).toBeGreaterThan(fab!)
  })
})

// A named surface would paint at full opacity over the splash or its cover, so
// whichever of them is on screen takes the names away.
describe('floating app surfaces under the intro splash', () => {
  const root = document.documentElement

  // The cover as the server sends it, under the app layout.
  function showCover(): void {
    document.body.innerHTML = renderToString(
      createElement(SplashProvider, null, createElement(SplashAnimationClient)),
    )
  }

  const hidden = [
    [
      'the cover on a load that will play the intro',
      () => {
        root.setAttribute('data-intro', 'pending')
        showCover()
      },
    ],
    [
      'the splash on screen',
      () => {
        document.body.innerHTML = renderToString(
          createElement(IntroSplash, { onComplete: () => undefined }),
        )
      },
    ],
    ['the handoff', () => root.setAttribute('data-brand-handoff', '')],
  ] as const

  const shown = [
    ['a repeat visit, whose cover is never visible', showCover],
    ['a page with no splash', () => undefined],
  ] as const

  function isNameRemoved(name: string): boolean {
    const surface = document.body.appendChild(document.createElement('div'))
    surface.className = `vt-${name}`
    return RULES.filter((rule) => rule.body!.includes('view-transition-name: none;'))
      .flatMap((rule) => rule.selectors)
      .some((selector) => !selector.startsWith('::') && surface.matches(selector))
  }

  afterEach(() => {
    root.removeAttribute('data-intro')
    root.removeAttribute('data-brand-handoff')
    document.body.innerHTML = ''
  })

  describe.each(SURFACES)('%s', (name) => {
    it.each(hidden)('has no group of its own under %s', (_state, arrange) => {
      arrange()
      expect(isNameRemoved(name)).toBe(true)
    })

    it.each(shown)('keeps its group on %s', (_state, arrange) => {
      arrange()
      expect(isNameRemoved(name)).toBe(false)
    })
  })
})
