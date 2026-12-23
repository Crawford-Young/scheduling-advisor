import * as React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startBackGuard } from './back-guard'
import { useBackCloses, useBackGuardSweep } from './use-back-closes'

// #799: the browser's Back closes the open panel instead of leaving the page.
// `router` stands for every other popstate listener (Next's router, the Events
// page's own): what it hears is what they would act on.

const SETTLE_MS = 20
const PAGE = '/calendar?view=week'
const PAGE_STATE = { __NA: true, tree: 'week' }

const router = vi.fn<(href: string) => void>()
const onRouterPop = (): void => router(window.location.pathname + window.location.search)

/** Lets the guard's own tick and the history steps it takes run out. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
}

async function back(): Promise<void> {
  window.history.back()
  await settle()
}

function tap(): void {
  window.dispatchEvent(new Event('pointerup'))
}

function here(): string {
  return window.location.pathname + window.location.search
}

function Panel({
  open = true,
  onBack,
}: {
  readonly open?: boolean
  readonly onBack: () => void
}): null {
  useBackCloses(open, onBack)
  return null
}

function Sweep(): null {
  useBackGuardSweep()
  return null
}

// As `instrumentation-client.ts` does: before the router adds its listener.
startBackGuard()

beforeEach(() => {
  window.history.pushState({ __NA: true, tree: 'before' }, '', '/before')
  window.history.pushState(PAGE_STATE, '', PAGE)
  window.addEventListener('popstate', onRouterPop)
})

afterEach(async () => {
  cleanup()
  await settle()
  window.removeEventListener('popstate', onRouterPop)
  router.mockClear()
})

describe('useBackCloses', () => {
  it('Back with a panel open asks the panel and stays on the page', async () => {
    const onBack = vi.fn()
    render(<Panel onBack={onBack} />)
    await settle()
    await back()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(here()).toBe(PAGE)
    expect(router).not.toHaveBeenCalled()
  })

  it("keeps the router's own state on the entry it adds", async () => {
    render(<Panel onBack={vi.fn()} />)
    await settle()
    expect(window.history.state).toMatchObject(PAGE_STATE)
    expect(window.history.state).not.toEqual(PAGE_STATE)
  })

  it('a panel that stays open answers every Back', async () => {
    const onBack = vi.fn()
    render(<Panel onBack={onBack} />)
    await settle()
    await back()
    await back()
    await back()
    expect(onBack).toHaveBeenCalledTimes(3)
    expect(here()).toBe(PAGE)
  })

  // Chrome's own Back skips the entries of a page that added one with no tap since
  // the last step, so two are added while the tap that opened the panel counts.
  // Chrome with its toolbar's Back is the only place the skip itself shows.
  it('adds two entries on opening, none on the first Back, and the used one on the next tap', async () => {
    const onBack = vi.fn()
    const adds = vi.spyOn(window.history, 'pushState')
    render(<Panel onBack={onBack} />)
    await settle()
    expect(adds).toHaveBeenCalledTimes(2)
    await back()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(adds).toHaveBeenCalledTimes(2)
    tap()
    expect(adds).toHaveBeenCalledTimes(3)
    tap()
    expect(adds).toHaveBeenCalledTimes(3)
    adds.mockRestore()
  })

  it.each([
    ['closed after one Back', ['back']],
    ['closed after one Back and a tap', ['back', 'tap']],
    ['closed after two Backs', ['back', 'back']],
    ['closed after three Backs and a tap', ['back', 'back', 'back', 'tap']],
  ])('a panel %s leaves no entry behind', async (_what, steps) => {
    const view = render(<Panel onBack={vi.fn()} />)
    await settle()
    for (const step of steps) {
      if (step === 'back') await back()
      else tap()
    }
    view.unmount()
    await settle()
    expect(window.history.state).toEqual(PAGE_STATE)
    expect(router).not.toHaveBeenCalled()
    await back()
    expect(here()).toBe('/before')
  })

  it('a tap with nothing open adds nothing', async () => {
    const view = render(<Panel onBack={vi.fn()} />)
    await settle()
    view.unmount()
    tap()
    await settle()
    tap()
    expect(window.history.state).toEqual(PAGE_STATE)
  })

  it('Forward between the entries asks no one, and Back still does', async () => {
    const onBack = vi.fn()
    render(<Panel onBack={onBack} />)
    await settle()
    await back()
    window.history.forward()
    await settle()
    expect(onBack).toHaveBeenCalledTimes(1)
    await back()
    expect(onBack).toHaveBeenCalledTimes(2)
    expect(here()).toBe(PAGE)
    expect(router).not.toHaveBeenCalled()
  })

  // happy-dom has no Navigation API, as some browsers: the lost marker is not reported.
  it('closing after a refresh rewrote the entry leaves none behind', async () => {
    const view = render(<Panel onBack={vi.fn()} />)
    await settle()
    window.history.replaceState(PAGE_STATE, '')
    view.unmount()
    await settle()
    await back()
    expect(here()).toBe('/before')
  })

  it('calls the handler of the latest render', async () => {
    const first = vi.fn()
    const latest = vi.fn()
    const view = render(<Panel onBack={first} />)
    await settle()
    view.rerender(<Panel onBack={latest} />)
    await back()
    expect(first).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledTimes(1)
  })

  it('once Back closed the panel, the next Back leaves the page', async () => {
    const view = render(
      <Panel onBack={() => view.rerender(<Panel open={false} onBack={vi.fn()} />)} />,
    )
    await settle()
    await back()
    expect(window.history.state).toEqual(PAGE_STATE)
    await back()
    expect(here()).toBe('/before')
    expect(router).toHaveBeenCalledExactlyOnceWith('/before')
  })

  it.each([
    [
      'closed',
      (view: ReturnType<typeof render>) => view.rerender(<Panel open={false} onBack={vi.fn()} />),
    ],
    ['unmounted', (view: ReturnType<typeof render>) => view.unmount()],
  ])('a panel %s by code leaves no entry behind and tells no one', async (_how, close) => {
    const onBack = vi.fn()
    const view = render(<Panel onBack={onBack} />)
    await settle()
    close(view)
    await settle()
    expect(window.history.state).toEqual(PAGE_STATE)
    expect(router).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()
    await back()
    expect(here()).toBe('/before')
  })

  it('leaves no entry behind under StrictMode', async () => {
    const view = render(<Panel onBack={vi.fn()} />, { wrapper: React.StrictMode })
    await settle()
    view.unmount()
    await settle()
    await back()
    expect(here()).toBe('/before')
  })

  it('Back goes to the panel opened last', async () => {
    const editor = vi.fn()
    const question = vi.fn()
    const view = render(
      <>
        <Panel onBack={editor} />
        <Panel key="question" onBack={question} />
      </>,
    )
    await settle()
    await back()
    expect(question).toHaveBeenCalledTimes(1)
    expect(editor).not.toHaveBeenCalled()
    view.unmount()
    await settle()
    await back()
    expect(here()).toBe('/before')
  })

  it('one panel closing as another opens keeps the entry', async () => {
    const question = vi.fn()
    const steps = vi.spyOn(window.history, 'go')
    const view = render(<Panel key="editor" onBack={vi.fn()} />)
    await settle()
    view.rerender(<Panel key="question" onBack={question} />)
    await settle()
    expect(steps).not.toHaveBeenCalled()
    steps.mockRestore()
    await back()
    expect(question).toHaveBeenCalledTimes(1)
  })

  it('a panel opened while the entry is being taken away gets its own', async () => {
    const onBack = vi.fn()
    // A browser steps back later than the call; happy-dom steps at once.
    const step = window.history.go.bind(window.history)
    const steps = vi.spyOn(window.history, 'go').mockImplementationOnce((delta) => {
      setTimeout(() => step(delta), SETTLE_MS)
    })
    const view = render(<Panel onBack={vi.fn()} />)
    await settle()
    view.unmount()
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS / 2))
    expect(steps).toHaveBeenCalledTimes(1)
    render(<Panel onBack={onBack} />)
    await settle()
    await settle()
    steps.mockRestore()
    await back()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(here()).toBe(PAGE)
  })

  it('a step of several entries is a real leave: the router hears it', async () => {
    const onBack = vi.fn()
    render(<Panel onBack={onBack} />)
    await settle()
    window.history.go(-3)
    await settle()
    expect(router).toHaveBeenCalledExactlyOnceWith('/before')
    expect(onBack).not.toHaveBeenCalled()
  })

  it('a navigation from inside the panel is kept, and Back from it skips the left entry', async () => {
    const view = render(<Panel onBack={vi.fn()} />)
    await settle()
    window.history.pushState({ __NA: true, tree: 'goals' }, '', '/goals')
    view.unmount()
    await settle()
    expect(here()).toBe('/goals')
    await back()
    expect(window.history.state).toEqual(PAGE_STATE)
    expect(router).toHaveBeenCalledExactlyOnceWith(PAGE)
  })

  it('Forward after a Back that closed the panel stays on the page', async () => {
    const view = render(
      <Panel onBack={() => view.rerender(<Panel open={false} onBack={vi.fn()} />)} />,
    )
    await settle()
    await back()
    window.history.forward()
    await settle()
    expect(window.history.state).toEqual(PAGE_STATE)
    expect(here()).toBe(PAGE)
  })

  it('Forward onto the left entry with a panel open again uses it', async () => {
    const onBack = vi.fn()
    const view = render(<Panel key="first" onBack={vi.fn()} />)
    await settle()
    view.rerender(<p />)
    await settle()
    // Forward pressed in the moment before the reopened panel gets its entry.
    view.rerender(<Panel key="second" onBack={onBack} />)
    window.history.forward()
    await settle()
    await back()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(here()).toBe(PAGE)
  })

  it('works on an entry that has no state', async () => {
    window.history.pushState(null, '', '/plain')
    const onBack = vi.fn()
    render(<Panel onBack={onBack} />)
    await settle()
    await back()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(here()).toBe('/plain')
  })

  it('leaves the history of a page that opens nothing alone', async () => {
    render(<Panel open={false} onBack={vi.fn()} />)
    await settle()
    expect(window.history.state).toEqual(PAGE_STATE)
    await back()
    expect(router).toHaveBeenCalledExactlyOnceWith('/before')
  })
})

describe('after a reload with a panel open', () => {
  /** The entries it had, put back as a reload keeps them. */
  async function reloadedOnGuard(): Promise<void> {
    const adds = vi.spyOn(window.history, 'pushState')
    const view = render(<Panel onBack={vi.fn()} />)
    await settle()
    const states = adds.mock.calls.map(([state]) => state as unknown)
    adds.mockRestore()
    view.unmount()
    await settle()
    for (const state of states) window.history.pushState(state, '')
  }

  it('the sweep takes the left entry away', async () => {
    await reloadedOnGuard()
    render(<Sweep />)
    await settle()
    expect(window.history.state).toEqual(PAGE_STATE)
    expect(router).not.toHaveBeenCalled()
  })

  it('a panel open on arrival uses the left entry again', async () => {
    await reloadedOnGuard()
    const onBack = vi.fn()
    const view = render(<Panel onBack={onBack} />)
    await settle()
    await back()
    expect(onBack).toHaveBeenCalledTimes(1)
    view.unmount()
    await settle()
    await back()
    expect(here()).toBe('/before')
  })
})
