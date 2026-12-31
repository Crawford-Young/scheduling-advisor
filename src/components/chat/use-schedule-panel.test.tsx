import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { localWeekRange } from '@/lib/chat/day-range'
import { useSchedulePanel, type SchedulePanelControl } from './use-schedule-panel'

const getPanelWeekMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-events', () => ({ getPanelWeek: getPanelWeekMock }))
vi.mock('@/lib/action-error-notice', () => ({ noticeActionError: vi.fn() }))

const WEEK_A = '2026-05-31'
const WEEK_B = '2026-06-07'
const at = (month: number, day: number, hour: number): string =>
  new Date(2026, month, day, hour).toISOString()
const IN_A = { id: 'a', title: 'Reading', start: at(5, 2, 9), end: at(5, 2, 10) }
const IN_B = { id: 'b', title: 'Walk', start: at(5, 9, 9), end: at(5, 9, 10) }
const OVER_BOTH = { id: 'ab', title: 'Trip', start: at(5, 6, 20), end: at(5, 7, 8) }
const listed = (e: typeof IN_A) => ({ ...e, type: 'habit' as const })
const stored = (e: typeof IN_A) => ({ ...e, allDay: false })

function setup(): {
  readonly result: { readonly current: SchedulePanelControl }
  readonly ids: () => readonly string[]
} {
  const { result } = renderHook(() => useSchedulePanel())
  return { result, ids: () => result.current.state.events.map((e) => e.id) }
}

describe('useSchedulePanel', () => {
  beforeEach(() => getPanelWeekMock.mockResolvedValue([]))
  afterEach(() => vi.resetAllMocks())

  it('reads nothing until a change is confirmed', async () => {
    const { result, ids } = setup()
    await act(async () => {
      result.current.onScheduleUpdate(WEEK_A, [listed(IN_A)])
      result.current.onDayShown('2026-06-10')
    })
    expect(getPanelWeekMock).not.toHaveBeenCalled()
    expect(ids()).toEqual(['a'])
    expect(result.current.state.events[0]?.color).toBe('green')
  })

  it('replaces only the week it read, with what reaches into it', async () => {
    const { result, ids } = setup()
    await act(async () => {
      result.current.onScheduleUpdate(WEEK_B, [listed(IN_A), listed(IN_B), listed(OVER_BOTH)])
    })
    await act(async () => result.current.onChanged())
    expect(ids()).toEqual(['a'])
    getPanelWeekMock.mockResolvedValue([stored(IN_A), stored(OVER_BOTH)])
    await act(async () => result.current.onDayShown('2026-06-02'))
    expect(getPanelWeekMock).toHaveBeenLastCalledWith(localWeekRange(WEEK_A))
    expect(ids()).toEqual(['a', 'ab'])
  })

  it('keeps the colour of an event already drawn when its week is read', async () => {
    getPanelWeekMock.mockResolvedValue([stored(IN_A), stored(OVER_BOTH)])
    const { result } = setup()
    await act(async () => result.current.onScheduleUpdate(WEEK_A, [listed(IN_A)]))
    await act(async () => result.current.onChanged())
    expect(result.current.state.events.map((e) => e.color)).toEqual(['green', 'default'])
  })

  it('reads a week once per change', async () => {
    const { result } = setup()
    await act(async () => result.current.onScheduleUpdate(WEEK_A, []))
    await act(async () => result.current.onChanged())
    await act(async () => result.current.onDayShown('2026-06-10'))
    await act(async () => result.current.onDayShown('2026-06-02'))
    expect(getPanelWeekMock).toHaveBeenCalledTimes(2)
    await act(async () => result.current.onChanged())
    await act(async () => result.current.onDayShown('2026-06-10'))
    expect(getPanelWeekMock).toHaveBeenCalledTimes(4)
  })

  it("does not draw Cy's older list over what was read", async () => {
    getPanelWeekMock.mockResolvedValue([stored(IN_A)])
    const { result, ids } = setup()
    await act(async () => result.current.onScheduleUpdate(WEEK_A, []))
    await act(async () => result.current.onChanged())
    await act(async () => result.current.onScheduleUpdate(WEEK_A, [listed(IN_B)]))
    expect(ids()).toEqual(['a'])
    expect(getPanelWeekMock).toHaveBeenCalledTimes(1)
  })

  it('stays closed for an event confirmed while nothing was drawn', async () => {
    const { result } = setup()
    await act(async () => result.current.onEventResolved('call', 'confirmed'))
    expect(result.current.state.visible).toBe(false)
    expect(getPanelWeekMock).not.toHaveBeenCalled()
  })

  it('says only of the week whose read failed that it may be out of date', async () => {
    getPanelWeekMock.mockResolvedValueOnce(null)
    const { result, ids } = setup()
    await act(async () => result.current.onScheduleUpdate(WEEK_A, [listed(IN_A)]))
    await act(async () => result.current.onChanged())
    expect(result.current.outOfDate).toBe(true)
    expect(ids()).toEqual(['a'])
    await act(async () => result.current.onDayShown('2026-06-10'))
    expect(result.current.outOfDate).toBe(false)
    getPanelWeekMock.mockRejectedValueOnce(new Error('offline'))
    await act(async () => result.current.onDayShown('2026-06-02'))
    expect(result.current.outOfDate).toBe(true)
    await act(async () => result.current.onRetry())
    await waitFor(() => expect(result.current.outOfDate).toBe(false))
    expect(ids()).toEqual([])
  })

  it('draws no event or proposal whose time is no time', async () => {
    const { result, ids } = setup()
    const proposal = {
      toolCallId: 'p',
      title: 'Walk',
      date: '2026-06-02',
      start: '9:00',
      end: '10:00',
    }
    await act(async () => {
      result.current.onScheduleUpdate(WEEK_A, [
        listed({ ...IN_A, start: 'morning' }),
        listed({ ...IN_A, end: 'noon' }),
      ])
      result.current.onEventProposed({ ...proposal, start: 'soon' })
      result.current.onEventProposed({ ...proposal, date: 'tomorrow' })
      result.current.onEventProposed({ ...proposal, end: 'later' })
    })
    expect(ids()).toEqual([])
    await act(async () => result.current.onEventProposed(proposal))
    expect(ids()).toEqual(['p'])
  })
})
