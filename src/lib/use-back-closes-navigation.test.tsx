import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startBackGuard } from './back-guard'
import { useBackCloses } from './use-back-closes'

// #799: the router rewrites the current history entry whenever a refresh or a
// `router.replace` lands, without the guard's marker. Where the browser has the
// Navigation API the guard hears of it, keeps its marker and carries what was
// written down to the page's own entry. happy-dom has no Navigation API, so the
// test reports each change itself, the guard's own included, as a browser does.

const SETTLE_MS = 20
const ARRIVED = '/events?edit=run'
const ARRIVED_STATE = { __NA: true, tree: 'edit' }
const REPLACED = '/events'
const REPLACED_STATE = { __NA: true, tree: 'list' }

const navigation = new EventTarget()
const router = vi.fn()
let earlyListener: (() => void) | null = null
// Added before the guard's own listener.
window.addEventListener('popstate', () => earlyListener?.(), { capture: true })

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
}

function report(navigationType: 'push' | 'replace' | 'traverse'): void {
  navigation.dispatchEvent(
    Object.assign(new Event('currententrychange'), { navigationType, from: null }),
  )
}

/** What the router's history writer does as a `replace` or a refresh lands. */
function routerReplaces(state: object, url: string): void {
  window.history.replaceState(state, '', url)
}

function here(): string {
  return window.location.pathname + window.location.search
}

function Panel({ onBack }: { readonly onBack: () => void }): null {
  useBackCloses(true, onBack)
  return null
}

// As `instrumentation-client.ts` does: before the router adds its listener.
beforeAll(() => {
  vi.stubGlobal('navigation', navigation)
  startBackGuard()
})

beforeEach(() => {
  vi.stubGlobal('navigation', navigation)
  const push = window.history.pushState.bind(window.history)
  const replace = window.history.replaceState.bind(window.history)
  vi.spyOn(window.history, 'pushState').mockImplementation((...args) => {
    push(...args)
    report('push')
  })
  vi.spyOn(window.history, 'replaceState').mockImplementation((...args) => {
    replace(...args)
    report('replace')
  })
  window.history.pushState({ __NA: true, tree: 'before' }, '', '/before')
  window.history.pushState(ARRIVED_STATE, '', ARRIVED)
  window.addEventListener('popstate', router)
})

afterEach(async () => {
  cleanup()
  await settle()
  window.removeEventListener('popstate', router)
  router.mockClear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useBackCloses with the router writing under an open panel', () => {
  it('Back asks the panel, every time', async () => {
    const onBack = vi.fn()
    render(<Panel onBack={onBack} />)
    await settle()
    window.history.back()
    await settle()
    window.history.back()
    await settle()
    expect(onBack).toHaveBeenCalledTimes(2)
    expect(router).not.toHaveBeenCalled()
  })

  it('closing by code after a refresh landed leaves no entry behind', async () => {
    const view = render(<Panel onBack={vi.fn()} />)
    await settle()
    routerReplaces(ARRIVED_STATE, ARRIVED)
    view.unmount()
    await settle()
    expect(window.history.state).toEqual(ARRIVED_STATE)
    expect(router).not.toHaveBeenCalled()
    window.history.back()
    await settle()
    expect(here()).toBe('/before')
  })

  it("carries a replaced URL down to the page's own entry on close", async () => {
    const view = render(<Panel onBack={vi.fn()} />)
    await settle()
    routerReplaces(REPLACED_STATE, REPLACED)
    view.unmount()
    await settle()
    expect(here()).toBe(REPLACED)
    expect(window.history.state).toEqual(REPLACED_STATE)
  })

  it('carries it down on Back too, before the panel is asked', async () => {
    const seen: string[] = []
    render(<Panel onBack={() => seen.push(here())} />)
    await settle()
    routerReplaces(REPLACED_STATE, REPLACED)
    window.history.back()
    await settle()
    expect(seen).toEqual([REPLACED])
    expect(router).not.toHaveBeenCalled()
  })

  // Seen in Chromium: `popstate` listeners on window run in the order they were
  // added, so one from before the guard's writes before the guard hears of Back.
  it('a write between the step back and its popstate is not taken for the guard', async () => {
    const onBack = vi.fn()
    const steps = vi.spyOn(window.history, 'back')
    render(<Panel onBack={onBack} />)
    await settle()
    const early = (): void => {
      report('traverse')
      routerReplaces(ARRIVED_STATE, ARRIVED)
    }
    earlyListener = early
    window.history.back()
    await settle()
    earlyListener = null
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(steps).toHaveBeenCalledTimes(1)
    expect(here()).toBe(ARRIVED)
  })

  it('leaves what the router writes with nothing open alone', async () => {
    const view = render(<Panel onBack={vi.fn()} />)
    await settle()
    view.unmount()
    await settle()
    routerReplaces(REPLACED_STATE, REPLACED)
    expect(window.history.state).toEqual(REPLACED_STATE)
  })

  it('a pushed page ends the guard; other changes do not touch it', async () => {
    const onBack = vi.fn()
    const view = render(<Panel onBack={onBack} />)
    await settle()
    window.history.pushState({ __NA: true, tree: 'goals' }, '', '/goals')
    routerReplaces({ __NA: true, tree: 'goals' }, '/goals')
    expect(window.history.state).toEqual({ __NA: true, tree: 'goals' })
    view.unmount()
    await settle()
    expect(here()).toBe('/goals')
    expect(onBack).not.toHaveBeenCalled()
  })
})
