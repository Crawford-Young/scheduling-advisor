import { describe, expect, it, vi } from 'vitest'
import {
  saveMovesOnCurrentTime,
  saveOnCurrentTime,
  saveOnSeenTime,
  timeRefusalOf,
  type SentMove,
} from './save-on-current-time'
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

describe('saveMovesOnCurrentTime', () => {
  const dragged = (id: string, to: EventTime, opening = time(7, 9, 10)) => ({
    id,
    startAt: to.startAt!,
    endAt: to.endAt!,
    opening,
  })
  const sent = (id: string, to: EventTime, timeSeen: EventTime): SentMove => ({
    id,
    startAt: to.startAt!,
    endAt: to.endAt!,
    timeSeen,
  })
  const retimed = (id: string, current: EventTime): object => ({
    ...changedTo(current),
    retimed: [{ id, current }],
  })
  const answering = (...answers: object[]) => {
    const send = vi.fn<(moves: readonly SentMove[]) => Promise<object>>()
    answers.forEach((answer) => send.mockResolvedValueOnce(answer))
    return send
  }

  it('sends every move once, each with the time its chip showed', async () => {
    const send = answering(SAVED)

    const result = await saveMovesOnCurrentTime({
      moves: [dragged('a', time(8, 9, 10)), dragged('b', time(8, 11, 12), time(7, 11, 12))],
      send,
    })
    expect(result).toBe(SAVED)
    expect(send).toHaveBeenCalledExactlyOnceWith([
      sent('a', time(8, 9, 10), time(7, 9, 10)),
      sent('b', time(8, 11, 12), time(7, 11, 12)),
    ])
  })

  it('sends a move with no known time without one', async () => {
    const send = answering(SAVED)
    const { startAt, endAt } = time(8, 9, 10)

    await saveMovesOnCurrentTime({ moves: [{ id: 'a', startAt: startAt!, endAt: endAt! }], send })
    expect(send).toHaveBeenCalledExactlyOnceWith([{ id: 'a', startAt, endAt }])
  })

  it('keeps the start stored now when only the end was dragged, and the other moves as dropped', async () => {
    const stored = time(7, 8, 10)
    const send = answering(retimed('a', stored), SAVED)

    const result = await saveMovesOnCurrentTime({
      moves: [dragged('a', time(7, 9, 12)), dragged('b', time(8, 9, 10))],
      send,
    })
    expect(result).toBe(SAVED)
    expect(send).toHaveBeenLastCalledWith([
      sent('a', time(7, 8, 12), stored),
      sent('b', time(8, 9, 10), time(7, 9, 10)),
    ])
  })

  it('never writes back the older length for an event dragged to another day', async () => {
    const send = answering(retimed('a', time(7, 9, 12)), SAVED)

    await saveMovesOnCurrentTime({ moves: [dragged('a', time(8, 9, 10))], send })
    expect(send).toHaveBeenLastCalledWith([sent('a', time(8, 9, 12), time(7, 9, 12))])
  })

  it.each([
    ['its end changed', time(7, 9, 12), time(7, 10, 13)],
    ['its start changed', time(7, 8, 10), time(7, 10, 12)],
    ['both edges changed', time(7, 7, 12), time(7, 10, 15)],
  ])(
    'keeps the length stored now for a move to another clock, when %s',
    async (_name, stored, to) => {
      const send = answering(retimed('a', stored), SAVED)

      await saveMovesOnCurrentTime({ moves: [dragged('a', time(7, 10, 11))], send })
      expect(send).toHaveBeenLastCalledWith([sent('a', to, stored)])
    },
  )

  it.each([
    ['became all-day', time(7, 9, 10), { ...time(7, 0, 23), allDay: true }],
    ['stopped being all-day', { ...time(7, 0, 23), allDay: true }, time(7, 9, 10)],
  ])('moves nothing when an event %s', async (_label, opening, current) => {
    const send = answering(retimed('a', current))

    const result = await saveMovesOnCurrentTime({
      moves: [dragged('a', time(8, 9, 10), opening)],
      send,
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(timeRefusalOf(result)).toEqual({
      refusedTime: current,
      shownTime: current,
      reason: 'all-day-changed',
    })
  })

  it('keeps the stored length of an all-day event moved to another day', async () => {
    const opening = { ...time(7, 0, 1), allDay: true }
    const stored = { startAt: at(7, 0), endAt: at(8, 1), allDay: true }
    const send = answering(retimed('a', stored), SAVED)

    await saveMovesOnCurrentTime({
      moves: [dragged('a', time(9, 0, 1), opening)],
      send,
    })
    expect(send).toHaveBeenLastCalledWith([
      sent('a', { startAt: at(9, 0), endAt: at(10, 1), allDay: true }, stored),
    ])
  })

  it('moves nothing when one of them would end before it starts', async () => {
    const current = time(7, 14, 15)
    const send = answering(retimed('b', current))

    const result = await saveMovesOnCurrentTime({
      moves: [dragged('a', time(8, 9, 10)), dragged('b', time(7, 9, 12))],
      send,
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(timeRefusalOf(result)).toMatchObject({ reason: 'ends-before-start' })
  })

  it('refuses a move whose time changed again while it was resent, without a third try', async () => {
    const latest = time(7, 8, 11)
    const send = answering(retimed('a', time(7, 8, 10)), retimed('a', latest))

    const result = await saveMovesOnCurrentTime({ moves: [dragged('a', time(8, 9, 10))], send })
    expect(send).toHaveBeenCalledTimes(2)
    expect(timeRefusalOf(result)).toEqual({
      refusedTime: latest,
      shownTime: latest,
      reason: 'changed-again',
    })
  })

  it('hands another failure of the resend back as it is', async () => {
    const failed = { error: 'Not found' }
    const send = answering(retimed('a', time(7, 8, 10)), failed)

    const result = await saveMovesOnCurrentTime({ moves: [dragged('a', time(8, 9, 10))], send })
    expect(result).toBe(failed)
  })
})
