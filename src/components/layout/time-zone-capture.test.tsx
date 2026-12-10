import * as React from 'react'
import { render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const captureTimeZone = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/time-zone', () => ({ captureTimeZone }))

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
    captureTimeZone.mockResolvedValue({ data: { written: true } })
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

  it('still captures, without throwing, when session storage is blocked', () => {
    browserZone(NEW_YORK)
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    render(<TimeZoneCapture storedTimeZone="UTC" />)
    expect(captureTimeZone).toHaveBeenCalledExactlyOnceWith({ timeZone: NEW_YORK })
  })

  it('swallows a failed call: the zone is a best effort, retried next session', async () => {
    browserZone(NEW_YORK)
    captureTimeZone.mockRejectedValueOnce(new Error('network'))
    render(<TimeZoneCapture storedTimeZone="UTC" />)
    await expect(captureTimeZone.mock.results[0]!.value).rejects.toThrow('network')
  })
})
