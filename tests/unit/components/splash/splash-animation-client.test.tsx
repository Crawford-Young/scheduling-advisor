import { render, screen } from '@testing-library/react'
import { StrictMode, act } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SplashProvider, useSplash } from '@/components/splash/splash-provider'
import { SplashAnimationClient } from '@/components/splash/splash-animation-client'
import { IntroWithdraw } from '@/components/splash/intro-withdraw'
import {
  INTRO_GATE_SCRIPT,
  INTRO_STORAGE_KEY,
  setIntroEnabled,
  withdrawIntro,
} from '@/lib/intro-preference'

const { startBrandHandoffMock } = vi.hoisted(() => ({
  startBrandHandoffMock: vi.fn(async (update: () => void) => update()),
}))

vi.mock('@/lib/ui', () => ({ startBrandHandoff: startBrandHandoffMock }))

// The real IntroSplash is covered in intro-splash.test.tsx; this stand-in
// exposes its one contract here, the completion callback.
vi.mock('@/components/splash/intro-splash', () => ({
  IntroSplash: ({ onComplete }: { onComplete: () => void }): React.JSX.Element => (
    <div data-testid="splash">
      <button onClick={onComplete}>complete</button>
    </div>
  ),
}))

function stubReducedMotion(reduce: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reduce : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia
}

/** A fresh page load: the <head> script runs before anything renders. */
function loadPage(): void {
  document.documentElement.removeAttribute('data-intro')
  new Function(INTRO_GATE_SCRIPT)()
}

function SettledProbe(): React.JSX.Element {
  const { splashSettled } = useSplash()
  return <span data-testid="settled">{splashSettled ? 'settled: yes' : 'settled: no'}</span>
}

function tree(): React.JSX.Element {
  return (
    <SplashProvider>
      <SplashAnimationClient />
      <SettledProbe />
    </SplashProvider>
  )
}

async function renderClient(): Promise<() => void> {
  let unmount: () => void = () => undefined
  await act(async () => {
    ;({ unmount } = render(tree()))
  })
  return unmount
}

function cover(): Element | null {
  return document.querySelector('[data-intro-cover]')
}

beforeEach(() => {
  localStorage.clear()
  startBrandHandoffMock.mockClear()
  stubReducedMotion(false)
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  document.documentElement.removeAttribute('data-intro')
  document.documentElement.removeAttribute('data-brand-handoff')
})

describe('SplashAnimationClient — play-once gate (#128)', () => {
  it('plays on the first visit and turns itself off for later loads', async () => {
    loadPage()
    await renderClient()
    expect(screen.getByTestId('splash')).toBeInTheDocument()
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('off')
  })

  it('stays quiet on a repeat visit and settles at once', async () => {
    loadPage()
    const unmount = await renderClient()
    unmount()
    loadPage()
    await renderClient()
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: yes')
    expect(cover()).toBeNull()
  })

  it('plays once more after Settings turns it back on, then goes quiet again', async () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'off')
    setIntroEnabled(true)
    loadPage()
    const unmount = await renderClient()
    expect(screen.getByTestId('splash')).toBeInTheDocument()
    unmount()
    loadPage()
    await renderClient()
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('off')
  })

  it('does not replay when the app layout remounts within the same page load', async () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'on')
    loadPage()
    const unmount = await renderClient()
    unmount()
    // e.g. app -> public page -> app via client-side navigation, after
    // Settings turned the intro on again: it waits for the next real load.
    setIntroEnabled(true)
    await renderClient()
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
  })

  it('renders nothing under prefers-reduced-motion and leaves the page uncovered', async () => {
    document.documentElement.setAttribute('data-intro', 'pending')
    stubReducedMotion(true)
    await renderClient()
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
    expect(cover()).toBeNull()
    expect(document.documentElement.getAttribute('data-intro')).toBeNull()
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: yes')
  })

  it('stays out of the way once the cover failsafe has already shown the page', async () => {
    loadPage()
    // Hydration arrived after the 4 s CSS failsafe hid the cover: the visitor
    // is already reading the page, so the intro must not play over it.
    const realComputedStyle = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) =>
      element instanceof Element && element.hasAttribute('data-intro-cover')
        ? ({ visibility: 'hidden' } as CSSStyleDeclaration)
        : realComputedStyle(element),
    )
    await renderClient()
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
    expect(cover()).toBeNull()
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: yes')
    expect(document.documentElement.getAttribute('data-intro')).toBeNull()
    // Not used up: it plays on the next load that hydrates in time.
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBeNull()
  })

  it('renders the page normally when storage is blocked', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    loadPage()
    await renderClient()
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: yes')
  })

  it('still plays without throwing when only the write is refused', async () => {
    loadPage()
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    } as unknown as Storage)
    await renderClient()
    expect(screen.getByTestId('splash')).toBeInTheDocument()
  })
})

describe('SplashAnimationClient — a 404 inside the app layout', () => {
  // An app route that calls notFound() after the (app) layout has streamed
  // (e.g. /u/no-such-user) renders the 404 inside the app shell; the 404 must
  // neither sit under the intro nor use it up.
  async function renderWith404(): Promise<void> {
    await act(async () => {
      render(
        <SplashProvider>
          <SplashAnimationClient />
          <IntroWithdraw />
          <SettledProbe />
        </SplashProvider>,
      )
    })
  }

  it('does not play over a 404 that renders with the app layout, and leaves the intro unused', async () => {
    loadPage()
    await renderWith404()
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
    expect(cover()).toBeNull()
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: yes')
    expect(document.documentElement.getAttribute('data-intro')).toBeNull()
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBeNull()
  })

  it('puts back the value from before the intro under StrictMode’s effect replay', async () => {
    loadPage()
    await act(async () => {
      render(
        <StrictMode>
          <SplashProvider>
            <SplashAnimationClient />
          </SplashProvider>
        </StrictMode>,
      )
    })
    // The replayed effect consumes a second time; the 404 then streams in.
    await act(async () => {
      withdrawIntro()
    })
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBeNull()
  })

  it('leaves a repeat visitor’s stored "off" alone', async () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'off')
    loadPage()
    await renderWith404()
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('off')
  })

  it('ends a playing intro when the 404 streams in later, and puts back a Settings "on"', async () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'on')
    loadPage()
    await renderClient()
    expect(screen.getByTestId('splash')).toBeInTheDocument()
    await act(async () => {
      withdrawIntro()
    })
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: yes')
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('on')
  })

  it('keeps the intro used up when the 404 arrives after it finished', async () => {
    loadPage()
    await renderClient()
    await act(async () => {
      screen.getByText('complete').click()
    })
    await act(async () => {
      withdrawIntro()
    })
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('off')
  })
})

describe('SplashAnimationClient — first paint', () => {
  it('server-renders the cover, so nothing flashes before the gate decides', () => {
    const html = renderToString(tree())
    expect(html).toContain('data-intro-cover')
    expect(html).not.toContain('data-testid="splash"')
  })

  it('swaps the cover for the splash in one step when the intro plays', async () => {
    loadPage()
    await renderClient()
    expect(cover()).toBeNull()
    expect(screen.getByTestId('splash')).toBeInTheDocument()
  })
})

describe('SplashAnimationClient — handoff', () => {
  it('hands the wordmark to the sidebar through startBrandHandoff and settles', async () => {
    loadPage()
    await renderClient()
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: no')
    await act(async () => {
      screen.getByText('complete').click()
    })
    expect(startBrandHandoffMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('splash')).not.toBeInTheDocument()
    expect(cover()).toBeNull()
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: yes')
    expect(document.documentElement.getAttribute('data-intro')).toBeNull()
  })

  // globals.css drops the floating surfaces' view-transition names under this
  // mark, so none of them paints over the fading splash.
  it('marks <html> for the whole handoff, from before it starts until it finishes', async () => {
    const root = document.documentElement
    let markedAtStart = false
    let finish: () => void = () => undefined
    startBrandHandoffMock.mockImplementationOnce((update: () => void) => {
      markedAtStart = root.hasAttribute('data-brand-handoff')
      update()
      return new Promise<void>((resolve) => {
        finish = resolve
      })
    })
    loadPage()
    await renderClient()
    expect(root).not.toHaveAttribute('data-brand-handoff')
    await act(async () => {
      screen.getByText('complete').click()
    })
    expect(markedAtStart).toBe(true)
    expect(root).toHaveAttribute('data-brand-handoff')
    await act(async () => {
      finish()
    })
    expect(root).not.toHaveAttribute('data-brand-handoff')
  })

  it('clears the mark when the handoff throws', async () => {
    let chain: Promise<void> = Promise.resolve()
    startBrandHandoffMock.mockImplementationOnce(() => {
      const failed = Promise.reject<void>(new Error('update threw'))
      const onSettled = failed.finally.bind(failed)
      // Holds what the component chains on, so the test takes the rejection.
      failed.finally = (callback) => {
        chain = onSettled(callback)
        // Handled at once: the assertion below only comes after the render settles.
        chain.catch(() => undefined)
        return chain
      }
      return failed
    })
    loadPage()
    await renderClient()
    await act(async () => {
      screen.getByText('complete').click()
    })
    await expect(chain).rejects.toThrow('update threw')
    expect(document.documentElement).not.toHaveAttribute('data-brand-handoff')
  })
})
