import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ROOT,
  allFiles,
  descendants,
  dynamicSpecifier,
  parse,
  resolveSpecifier,
  staticSpecifier,
} from './support/source-scan'

// #216 (after #212): an `sr-only` box is position: absolute. Inside AppShell's
// <main> scroller with no positioned ancestor it escapes to the fixed shell
// root, which then scrolls and shifts the whole app on a scroll-into-view.
// Everything a page renders sits in main, which globals.css makes `relative`.
// What can still escape is anything that renders OUTSIDE main yet is not a
// positioned or fixed shell box. Those are exactly the files the app layout
// reaches itself, so each one is audited here, by name, and a new one fails.
const LAYOUT = path.join(ROOT, 'src/app/(app)/layout.tsx')
const SR_ONLY = /(?:^|[\s'"`:])sr-only(?=[\s'"`]|$)/

/** Audited: where each layout-reachable `sr-only` renders, and what holds it. */
const AUDITED_OUTSIDE_MAIN: Readonly<Record<string, string>> = {
  'src/app/(app)/layout.tsx':
    'collapsed sidebar rail header, inside the fixed shell root, not main',
  'src/components/splash/intro-splash.tsx': 'inside the fixed inset-0 splash cover',
  'src/components/chat/chat-popup.tsx':
    'the Expand note in the popup header, whose ChatPanel is fixed',
  'src/components/chat/chat-messages-panel.tsx':
    'inside the fixed chat popup, a sibling of the shell',
  'src/components/chat/chat-popup-skeleton.tsx':
    'the loading label, in the fixed chat popup where the messages panel goes',
  'src/components/chat/chat-surface.tsx':
    'the cut-off announcement: in the popup, whose ChatPanel is fixed, or in main on /chat, which is relative',
  'src/components/feedback/feedback-report-button.tsx':
    'a label span inside a button in the topbar',
  'src/components/layout/skip-link.tsx':
    'the skip link, ahead of the shell and so outside main: first on the page where nothing scrolls, and fixed once focused',
  'src/components/cards/life-balance-view.tsx':
    'a data table for screen readers, drawn by the chat tool-result renderer: in the fixed popup, or in main on /chat, which is relative',
}

const rel = (file: string): string => path.relative(ROOT, file).split(path.sep).join('/')

function reachableFrom(entry: string): Set<string> {
  const seen = new Set<string>()
  const queue = [entry]
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    const tree = parse(file, readFileSync(file, 'utf8'))
    for (const node of [tree, ...descendants(tree)]) {
      const specifier = staticSpecifier(node) ?? dynamicSpecifier(node)
      if (specifier !== null) queue.push(...resolveSpecifier(file, specifier))
    }
  }
  return seen
}

describe('sr-only boxes stay inside the app shell scroller (#216)', () => {
  it('keeps main positioned, so a page sr-only box has a containing block inside the scroller', () => {
    const css = readFileSync(path.join(ROOT, 'src/app/globals.css'), 'utf8')
    const rule = /main:has\(> \[data-app-content\]\)\s*\{([^}]*)\}/.exec(css)
    expect(rule?.[1]).toMatch(/position:\s*relative;/)
  })

  it('renders the page children as the direct child of the shell, inside the wrapper main positions', () => {
    const layout = readFileSync(LAYOUT, 'utf8')
    expect(layout).toMatch(/<div\s+data-app-content[^>]*>\s*\{children\}\s*<\/div>/)
  })

  it('has audited every sr-only box the app layout can reach', () => {
    const reached = [...reachableFrom(LAYOUT)]
      .filter((file) => allFiles.includes(file))
      .filter((file) => SR_ONLY.test(readFileSync(file, 'utf8')))
      .map(rel)
      .sort()
    expect(reached).toEqual(Object.keys(AUDITED_OUTSIDE_MAIN).sort())
  })
})
