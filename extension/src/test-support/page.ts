import { readFileSync } from 'node:fs'
import path from 'node:path'
import { vi } from 'vitest'
import { FakeLocks, fakeChrome, type FakeChrome } from './fake-chrome'
import { FakeCybond } from './fake-cybond'

// One of the two pages as shipped, with the real service worker behind it and
// a fake browser and a fake Cybond behind that.

export interface Stage {
  readonly chrome: FakeChrome
  readonly cybond: FakeCybond
}

export function stage(): Stage {
  const chrome = fakeChrome()
  chrome.area.onSet = () => void chrome.events.stored.fire()
  const cybond = new FakeCybond()
  vi.stubGlobal('chrome', chrome)
  vi.stubGlobal('fetch', cybond.fetch)
  vi.stubGlobal('navigator', { locks: new FakeLocks() })
  return { chrome, cybond }
}

/** Opens `static/<name>.html` with its script running, over a freshly started worker. */
export async function open(name: 'blocked' | 'options', search = ''): Promise<void> {
  const html = readFileSync(path.join(__dirname, '../../static', `${name}.html`), 'utf8')
  // Without its stylesheet and script tags: this DOM loads no files.
  const page = new DOMParser().parseFromString(
    html.replace(/<link[^>]*>|<script[^>]*><\/script>/g, ''),
    'text/html',
  )
  document.title = page.title
  document.body.replaceChildren(...page.body.childNodes)
  window.history.replaceState(null, '', `/${name}.html${search}`)
  vi.resetModules()
  await import('../background')
  if (name === 'blocked') await import('../blocked')
  else await import('../options')
}

export const byId = (id: string): HTMLElement => document.getElementById(id)!

/** The words of an element that shows; null while it is hidden. */
export function shown(id: string): string | null {
  const element = byId(id)
  if (element.closest('[hidden]')) return null
  return element.textContent.replace(/\s+/g, ' ').trim()
}
