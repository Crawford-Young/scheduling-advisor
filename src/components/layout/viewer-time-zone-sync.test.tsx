import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const refresh = vi.hoisted(() => vi.fn())
// One router object, as Next's memoised useRouter returns, so the effect's deps hold.
const router = vi.hoisted(() => ({ refresh }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))

import { ViewerTimeZoneSync } from './viewer-time-zone-sync'

const LA = 'America/Los_Angeles'
const SETTLE_MS = 20

function browserZone(timeZone: string): void {
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
    timeZone,
  } as Intl.ResolvedDateTimeFormatOptions)
}

// Spies on the cookie accessor pair, undone newest first: restoring them in
// creation order leaves the first one's stub on `document` for later tests.
interface Restorable {
  readonly mockRestore: () => void
}

const cookieSpies: Restorable[] = []

/** A browser that drops every cookie write; returns the spy on the write. */
function refuseCookie(): ReturnType<typeof vi.spyOn> {
  cookieSpies.push(vi.spyOn(document, 'cookie', 'get').mockReturnValue(''))
  const setCookie = vi.spyOn(document, 'cookie', 'set').mockImplementation(() => {})
  cookieSpies.push(setCookie)
  return setCookie
}

function clearTzCookie(): void {
  document.cookie = 'tz=; Path=/; Max-Age=-1'
}

describe('ViewerTimeZoneSync', () => {
  beforeEach(() => {
    refresh.mockReset()
    clearTzCookie()
    delete document.documentElement.dataset.tzSync
  })

  afterEach(() => {
    while (cookieSpies.length > 0) cookieSpies.pop()?.mockRestore()
    vi.restoreAllMocks()
    clearTzCookie()
    delete document.documentElement.dataset.tzSync
  })

  it('renders nothing', () => {
    browserZone(LA)
    const { container } = render(<ViewerTimeZoneSync />)
    expect(container).toBeEmptyDOMElement()
  })

  it("writes the browser's zone to the tz cookie and refreshes once when it is missing", () => {
    browserZone(LA)

    render(
      <React.StrictMode>
        <ViewerTimeZoneSync />
      </React.StrictMode>,
    )

    expect(document.cookie).toContain('tz=America%2FLos_Angeles')
    // StrictMode runs the effect twice; the second run finds the cookie set.
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rewrites a cookie holding a different zone, and refreshes once', () => {
    document.cookie = 'tz=Asia%2FTokyo; Path=/'
    browserZone(LA)

    render(<ViewerTimeZoneSync />)

    expect(document.cookie).toContain('tz=America%2FLos_Angeles')
    expect(document.cookie).not.toContain('Asia')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('does nothing when the cookie already holds the zone', () => {
    document.cookie = 'tz=America%2FLos_Angeles; Path=/'
    browserZone(LA)
    const setCookie = vi.spyOn(document, 'cookie', 'set')

    render(<ViewerTimeZoneSync />)

    expect(setCookie).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('does nothing when the browser reports no zone', () => {
    browserZone('')
    render(<ViewerTimeZoneSync />)

    expect(document.cookie).not.toContain('tz=')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('never refreshes when the browser refuses the cookie, so blocked cookies cannot loop', () => {
    browserZone(LA)
    const setCookie = refuseCookie()

    render(<ViewerTimeZoneSync />)

    expect(setCookie).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('marks the cookie Secure on https, SameSite=Lax for a year site-wide', () => {
    browserZone(LA)
    vi.spyOn(window, 'location', 'get').mockReturnValue({
      ...window.location,
      protocol: 'https:',
    })
    const setCookie = vi.spyOn(document, 'cookie', 'set').mockImplementation(() => {})

    render(<ViewerTimeZoneSync />)

    expect(setCookie).toHaveBeenCalledWith(
      'tz=America%2FLos_Angeles; Path=/; Max-Age=31536000; SameSite=Lax; Secure',
    )
  })

  it('leaves Secure off on plain http (local dev)', () => {
    browserZone(LA)
    const setCookie = vi.spyOn(document, 'cookie', 'set')

    render(<ViewerTimeZoneSync />)

    expect(setCookie).toHaveBeenCalledWith(
      'tz=America%2FLos_Angeles; Path=/; Max-Age=31536000; SameSite=Lax',
    )
  })

  describe('the settled marker on <html>', () => {
    const marker = (): string | undefined => document.documentElement.dataset.tzSync

    interface GateProps {
      readonly armed: boolean
      readonly gate: Promise<void>
    }

    interface SlowRefresh {
      readonly harness: React.JSX.Element
      readonly open: () => void
    }

    function Gate({ armed, gate }: GateProps): null {
      if (armed) React.use(gate)
      return null
    }

    // A refresh whose new tree is not ready until `open()`: the transition
    // stays pending, as Next's does while the server renders.
    function slowRefresh(strict: boolean): SlowRefresh {
      let open = (): void => undefined
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      let arm: React.Dispatch<React.SetStateAction<boolean>> = () => undefined
      function Harness(): React.JSX.Element {
        const [armed, setArmed] = React.useState(false)
        arm = setArmed
        const sync = strict ? (
          <React.StrictMode>
            <ViewerTimeZoneSync />
          </React.StrictMode>
        ) : (
          <ViewerTimeZoneSync />
        )
        return (
          <React.Suspense fallback={null}>
            <Gate armed={armed} gate={gate} />
            {sync}
          </React.Suspense>
        )
      }
      refresh.mockImplementation(() => arm(true))
      return { harness: <Harness />, open }
    }

    // Outside `act` on purpose: a render that suspends under `act` leaves
    // React's act queue holding a stale callback, and later renders would not
    // flush their effects.
    it('leaves the marker absent until the refresh has committed, then sets it', async () => {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false)
      try {
        browserZone(LA)
        const slow = slowRefresh(false)
        const host = document.body.appendChild(document.createElement('div'))
        const root = createRoot(host)
        root.render(slow.harness)
        await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))

        expect(marker()).toBeUndefined()

        slow.open()

        await waitFor(() => expect(marker()).toBe('settled'))
        root.unmount()
        host.remove()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    // Last on purpose: it runs under `act`, which leaves the act queue stale
    // for any test after it.
    it('leaves the marker absent under StrictMode until its one refresh has committed', async () => {
      browserZone(LA)
      const slow = slowRefresh(true)
      await act(async () => {
        render(slow.harness)
      })

      expect(refresh).toHaveBeenCalledTimes(1)
      expect(marker()).toBeUndefined()

      await act(async () => slow.open())
      await act(async () => {})

      await waitFor(() => expect(marker()).toBe('settled'))
    })
  })
})
