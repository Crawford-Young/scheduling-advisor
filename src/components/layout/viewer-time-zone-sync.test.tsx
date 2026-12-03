import * as React from 'react'
import { render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

import { ViewerTimeZoneSync } from './viewer-time-zone-sync'

const LA = 'America/Los_Angeles'

function browserZone(timeZone: string): void {
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
    timeZone,
  } as Intl.ResolvedDateTimeFormatOptions)
}

function clearTzCookie(): void {
  document.cookie = 'tz=; Path=/; Max-Age=-1'
}

describe('ViewerTimeZoneSync', () => {
  beforeEach(() => {
    refresh.mockReset()
    clearTzCookie()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearTzCookie()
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
    vi.spyOn(document, 'cookie', 'get').mockReturnValue('')
    const setCookie = vi.spyOn(document, 'cookie', 'set').mockImplementation(() => {})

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
})
