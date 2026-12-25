import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getEventsForDay, getEventsForWeek } from '@/server/actions/day-events'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { useDayEvents, useWeekEvents } from './use-day-events'

vi.mock('@/server/actions/day-events', () => ({
  getEventsForDay: vi.fn(),
  getEventsForWeek: vi.fn(),
}))
const getEventsForDayMock = vi.mocked(getEventsForDay)
const noticeSignedOut = vi.hoisted(() => vi.fn<(error: unknown) => boolean>())
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut }))

const ORIGINAL_TZ = process.env.TZ

const event = {
  id: 'e1',
  title: 'Work',
  start: '2026-06-03T02:00:00.000Z',
  end: '2026-06-03T03:00:00.000Z',
  fixed: true,
  allDay: false,
}

describe('useDayEvents', () => {
  beforeEach(() => {
    getEventsForDayMock.mockReset()
    noticeSignedOut.mockReset()
  })

  afterEach(() => {
    if (ORIGINAL_TZ === undefined) delete process.env.TZ
    else process.env.TZ = ORIGINAL_TZ
  })

  it("looks up the browser's local day as instants, not a date string (Chicago)", async () => {
    process.env.TZ = 'America/Chicago'
    getEventsForDayMock.mockResolvedValue([event])
    const { result } = renderHook(() => useDayEvents('2026-06-02'))
    const chicagoJune2 = {
      dayStart: '2026-06-02T05:00:00.000Z',
      dayEnd: '2026-06-03T05:00:00.000Z',
    }
    expect(result.current.range).toEqual(chicagoJune2)
    expect(getEventsForDayMock).toHaveBeenCalledWith(chicagoJune2)
    // 21:00 Chicago on June 2 is June 3 in UTC: a UTC-day lookup would miss it.
    await waitFor(() => expect(result.current.lookup).toEqual({ status: 'ready', events: [event] }))
  })

  it('starts loading and fetches once', () => {
    getEventsForDayMock.mockReturnValue(new Promise(() => {}))
    const { result, rerender } = renderHook(() => useDayEvents('2026-06-02'))
    rerender()
    expect(result.current.lookup).toEqual({ status: 'loading' })
    expect(getEventsForDayMock).toHaveBeenCalledTimes(1)
  })

  it('reports a failed lookup', async () => {
    getEventsForDayMock.mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useDayEvents('2026-06-02'))
    await waitFor(() => expect(result.current.lookup).toEqual({ status: 'failed' }))
  })

  // #485: the proxy answers a signed-out server action 401, thrown as this error.
  it('hands a lookup refused signed out to the signed-out notice', async () => {
    const signedOut = new Error(SIGNED_OUT_ACTION_MESSAGE)
    getEventsForDayMock.mockRejectedValue(signedOut)
    const { result } = renderHook(() => useDayEvents('2026-06-02'))
    await waitFor(() => expect(result.current.lookup).toEqual({ status: 'failed' }))
    expect(noticeSignedOut).toHaveBeenCalledExactlyOnceWith(signedOut)
  })

  it('goes back to loading and refetches when the date changes', async () => {
    getEventsForDayMock.mockResolvedValueOnce([event])
    getEventsForDayMock.mockReturnValueOnce(new Promise(() => {}))
    const { result, rerender } = renderHook(({ date }) => useDayEvents(date), {
      initialProps: { date: '2026-06-02' },
    })
    await waitFor(() => expect(result.current.lookup.status).toBe('ready'))
    rerender({ date: '2026-06-03' })
    expect(result.current.lookup).toEqual({ status: 'loading' })
    expect(getEventsForDayMock).toHaveBeenCalledTimes(2)
  })

  it('ignores a resolved lookup that lands after unmount', async () => {
    let resolveFetch: (events: readonly never[]) => void = () => {}
    getEventsForDayMock.mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve
      }),
    )
    const { unmount } = renderHook(() => useDayEvents('2026-06-02'))
    unmount()
    resolveFetch([])
    await Promise.resolve()
  })

  it('ignores a rejected lookup that lands after unmount', async () => {
    let rejectFetch: (reason: Error) => void = () => {}
    getEventsForDayMock.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectFetch = reject
      }),
    )
    const { unmount } = renderHook(() => useDayEvents('2026-06-02'))
    unmount()
    rejectFetch(new Error('late'))
    await Promise.resolve()
  })
})

describe('useWeekEvents', () => {
  it('looks up seven local days from the given one, once, and never the day read', async () => {
    getEventsForDayMock.mockReset()
    vi.mocked(getEventsForWeek).mockReset().mockResolvedValue([event])
    const { result, rerender } = renderHook(() => useWeekEvents('2026-06-02'))
    expect(result.current).toEqual({ status: 'loading' })
    await waitFor(() => expect(result.current).toEqual({ status: 'ready', events: [event] }))
    rerender()
    expect(getEventsForWeek).toHaveBeenCalledExactlyOnceWith({
      dayStart: new Date(2026, 5, 2).toISOString(),
      dayEnd: new Date(2026, 5, 9).toISOString(),
    })
    expect(getEventsForDayMock).not.toHaveBeenCalled()
  })
})
