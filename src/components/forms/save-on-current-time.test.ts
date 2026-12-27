import { describe, expect, it, vi } from 'vitest'
import { saveOnCurrentTime, saveOnSeenTime, timeRefusalOf } from './save-on-current-time'
import { TIME_CHANGED_ELSEWHERE, type EventTime } from '@/lib/time-changed'

const at = (day: number, hour: number): string => new Date(2026, 0, day, hour).toISOString()
const time = (day: number, from: number, to: number): EventTime => ({
  startAt: at(day, from),
  endAt: at(day, to),
  allDay: false,
})
const changedTo = (current: EventTime): object => ({ error: TIME_CHANGED_ELSEWHERE, current })
const SAVED = { data: { id: 'evt-1' } }

describe('saveOnCurrentTime', () => {
  it('sends once, over the time the form opened on, when nothing changed elsewhere', async () => {
    const send = vi.fn<(time: object, seen: EventTime) => Promise<object>>()
    send.mockResolvedValue(SAVED)
    const values = time(7, 9, 12)

    expect(await saveOnCurrentTime({ values, opening: time(7, 9, 10), send })).toBe(SAVED)
    expect(send).toHaveBeenCalledExactlyOnceWith(values, time(7, 9, 10))
  })

  it('sends the person’s part once more over the time stored now', async () => {
    const send = vi.fn<(time: object, seen: EventTime) => Promise<object>>()
    send.mockResolvedValueOnce(changedTo(time(8, 8, 10))).mockResolvedValueOnce(SAVED)

    const result = await saveOnCurrentTime({
      values: time(7, 9, 12),
      opening: time(7, 9, 10),
      send,
    })
    expect(result).toBe(SAVED)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith(time(8, 8, 12), time(8, 8, 10))
  })

  it('hands a second change back as the failed save it is, without a third try', async () => {
    const send = vi.fn<(time: object, seen: EventTime) => Promise<object>>()
    send.mockResolvedValue(changedTo(time(8, 8, 10)))

    const result = await saveOnCurrentTime({
      values: time(7, 9, 12),
      opening: time(7, 9, 10),
      send,
    })
    expect(send).toHaveBeenCalledTimes(2)
    expect(timeRefusalOf(result)).toBeNull()
    expect(result).toEqual(changedTo(time(8, 8, 10)))
  })

  it('refuses an edit that would end before it starts, showing the stored time', async () => {
    const current = time(7, 14, 15)
    const send = vi.fn(async (): Promise<object> => changedTo(current))

    const result = await saveOnCurrentTime({
      values: time(7, 9, 12),
      opening: time(7, 9, 10),
      send,
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(timeRefusalOf(result)).toEqual({
      refusedTime: current,
      shownTime: current,
      reason: 'ends-before-start',
    })
  })

  it('refuses one that no longer fits, showing the person’s change over the stored time', async () => {
    const current = time(8, 9, 10)
    const send = vi.fn(async (): Promise<object> => changedTo(current))
    const fits = vi.fn(() => false)

    const result = await saveOnCurrentTime({
      values: time(7, 9, 12),
      opening: time(7, 9, 10),
      send,
      fits,
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(fits).toHaveBeenCalledExactlyOnceWith(current, time(8, 9, 12))
    expect(timeRefusalOf(result)).toEqual({
      refusedTime: current,
      shownTime: time(8, 9, 12),
      reason: 'other-weekday',
    })
  })
  it('refuses an edit with no time of its own that no longer fits, showing the stored one', async () => {
    const current = time(8, 9, 10)
    const send = vi.fn(async (): Promise<object> => changedTo(current))

    const result = await saveOnCurrentTime({
      values: {},
      opening: time(7, 9, 10),
      send,
      fits: () => false,
    })
    expect(send).toHaveBeenCalledExactlyOnceWith({}, time(7, 9, 10))
    expect(timeRefusalOf(result)).toEqual({
      refusedTime: current,
      shownTime: current,
      reason: 'other-weekday',
    })
  })
})

describe('saveOnSeenTime', () => {
  const values = time(7, 9, 12)
  const opening = time(7, 9, 10)

  it('sends the time as typed over the one the form opened on', async () => {
    const send = vi.fn(async (): Promise<object> => SAVED)

    expect(await saveOnSeenTime({ values, opening, send })).toBe(SAVED)
    expect(send).toHaveBeenCalledExactlyOnceWith(values, opening)
  })

  it('sends nothing again when the time was changed elsewhere, and shows that one where the two clash', async () => {
    const current = time(7, 14, 15)
    const send = vi.fn(async (): Promise<object> => changedTo(current))

    const result = await saveOnSeenTime({ values, opening, send })
    expect(send).toHaveBeenCalledTimes(1)
    // Only the end was typed, and 12 is before the start stored now.
    expect(timeRefusalOf(result)).toEqual({
      refusedTime: current,
      shownTime: current,
      reason: 'ends-before-start',
    })
  })

  it('shows the typed part over the time stored now where the two go together', async () => {
    const send = vi.fn(async (): Promise<object> => changedTo(time(7, 8, 10)))

    const result = await saveOnSeenTime({ values, opening, send })
    expect(send).toHaveBeenCalledTimes(1)
    expect(timeRefusalOf(result)).toEqual({
      refusedTime: time(7, 8, 10),
      shownTime: time(7, 8, 12),
      reason: 'series-shift',
    })
  })
})
