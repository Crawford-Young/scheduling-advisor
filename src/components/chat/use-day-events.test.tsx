import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getEventsForDay } from '@/server/actions/day-events'
import { useDayEvents } from './use-day-events'

vi.mock('@/server/actions/day-events', () => ({ getEventsForDay: vi.fn() }))
const getEventsForDayMock = vi.mocked(getEventsForDay)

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
