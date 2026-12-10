import * as React from 'react'
import { render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The spy only records calls. The reply comes from a plain function: a vi.fn
// attaches its own handlers to a promise it returns, which would hide a
// rejection the component leaves unhandled.
const captureTimeZone = vi.hoisted(() => vi.fn())
const reply = vi.hoisted(() => ({ next: (): Promise<unknown> => Promise.resolve() }))
vi.mock('@/server/actions/time-zone', () => ({
  captureTimeZone: (input: unknown) => {
    captureTimeZone(input)
    return reply.next()
  },
}))

import { CAPTURE_TRIED_KEY, TimeZoneCapture } from './time-zone-capture'

const NEW_YORK = 'America/New_York'

const RealDateTimeFormat = Intl.DateTimeFormat

/** The browser's own zone is `timeZone`; a formatter given a zone still resolves it for real. */
function browserZone(timeZone: string): void {
  // A `function`, not an arrow: `resolveTimeZone` calls it with `new`.
  vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (
    locales?: string | string[],
    options?: Intl.DateTimeFormatOptions,
  ) {
    return options?.timeZone === undefined
      ? { resolvedOptions: () => ({ timeZone }) }
      : new RealDateTimeFormat(locales, options)
  } as unknown as typeof Intl.DateTimeFormat)
}

describe('TimeZoneCapture', () => {
  beforeEach(() => {
    captureTimeZone.mockReset()
    reply.next = () => Promise.resolve({ data: { written: true } })
    window.sessionStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    window.sessionStorage.clear()
  })

  it("stores the browser's zone once while the stored zone is the default, and renders nothing", () => {
    browserZone(NEW_YORK)
    const { container } = render(
      <React.StrictMode>
        <TimeZoneCapture storedTimeZone="UTC" />
      </React.StrictMode>,
    )
    expect(container).toBeEmptyDOMElement()
    // StrictMode runs the effect twice; the session flag stops the second call.
    expect(captureTimeZone).toHaveBeenCalledExactlyOnceWith({ timeZone: NEW_YORK })
  })

  it('tries at most once per session, even after a remount', () => {
    browserZone(NEW_YORK)
    render(<TimeZoneCapture storedTimeZone="UTC" />).unmount()
    render(<TimeZoneCapture storedTimeZone="UTC" />)
    expect(captureTimeZone).toHaveBeenCalledTimes(1)
    expect(window.sessionStorage.getItem(CAPTURE_TRIED_KEY)).not.toBeNull()
  })

  it('never calls when the person already has a zone', () => {
    browserZone(NEW_YORK)
    render(<TimeZoneCapture storedTimeZone="Europe/Paris" />)
    expect(captureTimeZone).not.toHaveBeenCalled()
  })

  it.each(['UTC', 'Etc/UTC', 'Mars/Phobos'])(
    'never calls when the browser zone is %s: the default, or no zone',
    (zone) => {
      browserZone(zone)
      render(<TimeZoneCapture storedTimeZone="UTC" />)
      expect(captureTimeZone).not.toHaveBeenCalled()
    },
  )

  it('never calls over a chosen UTC (Etc/UTC)', () => {
    browserZone(NEW_YORK)
    render(<TimeZoneCapture storedTimeZone="Etc/UTC" />)
    expect(captureTimeZone).not.toHaveBeenCalled()
  })

  it('still captures, without throwing, when session storage is blocked', () => {
    browserZone(NEW_YORK)
    // A blocked storage throws on the property read itself (a SecurityError).
    const own = Object.getOwnPropertyDescriptor(window, 'sessionStorage')
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get: () => {
        throw new DOMException('blocked', 'SecurityError')
      },
    })
    try {
      expect(() => window.sessionStorage).toThrow('blocked')
      render(<TimeZoneCapture storedTimeZone="UTC" />)
    } finally {
      if (own) Object.defineProperty(window, 'sessionStorage', own)
      else Reflect.deleteProperty(window, 'sessionStorage')
    }
    expect(captureTimeZone).toHaveBeenCalledExactlyOnceWith({ timeZone: NEW_YORK })
  })

  it('swallows a failed call: no unhandled rejection, retried next session', async () => {
    browserZone(NEW_YORK)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      reply.next = () => Promise.reject(new Error('network'))
      render(<TimeZoneCapture storedTimeZone="UTC" />)
      expect(captureTimeZone).toHaveBeenCalledTimes(1)
      // Node reports an unhandled rejection once the microtasks drain.
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
