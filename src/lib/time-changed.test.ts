import { describe, expect, it } from 'vitest'
import {
  TIME_CHANGED_ELSEWHERE,
  currentTimeOf,
  timeChangedSince,
  timeRefusalText,
  timeSeenSchema,
  type EventTime,
} from './time-changed'

const STORED = {
  startAt: new Date('2026-01-08T15:00:00.000Z'),
  endAt: new Date('2026-01-08T16:00:00.000Z'),
  allDay: false,
}
const SEEN: EventTime = {
  startAt: '2026-01-08T15:00:00Z',
  endAt: '2026-01-08T16:00:00.000Z',
  allDay: false,
}

const at = (day: number, hour: number, minute = 0): string =>
  new Date(2026, 0, day, hour, minute).toISOString()

describe('timeChangedSince', () => {
  it('lets a save through that sends no seen time, or the stored one in any spelling', () => {
    expect(timeChangedSince(undefined, STORED)).toBeNull()
    expect(timeChangedSince(SEEN, STORED)).toBeNull()
    expect(
      timeChangedSince(
        { startAt: null, endAt: null, allDay: false },
        { startAt: null, endAt: null, allDay: false },
      ),
    ).toBeNull()
  })

  it.each([
    ['start', { ...SEEN, startAt: '2026-01-08T14:00:00.000Z' }],
    ['end', { ...SEEN, endAt: '2026-01-08T17:00:00.000Z' }],
    ['All day', { ...SEEN, allDay: true }],
    ['missing time', { ...SEEN, startAt: null, endAt: null }],
  ])('names the stored time when the seen %s differs', (_part, seen) => {
    expect(timeChangedSince(seen, STORED)).toEqual({
      error: TIME_CHANGED_ELSEWHERE,
      current: {
        startAt: '2026-01-08T15:00:00.000Z',
        endAt: '2026-01-08T16:00:00.000Z',
        allDay: false,
      },
    })
  })

  it('names an event with no time now', () => {
    expect(timeChangedSince(SEEN, { startAt: null, endAt: null, allDay: false })?.current).toEqual({
      startAt: null,
      endAt: null,
      allDay: false,
    })
  })
})

describe('currentTimeOf', () => {
  it('reads the stored time from that refusal alone', () => {
    expect(currentTimeOf({ error: TIME_CHANGED_ELSEWHERE, current: SEEN })).toEqual(SEEN)
    expect(currentTimeOf({ error: TIME_CHANGED_ELSEWHERE })).toBeNull()
    expect(currentTimeOf({ error: 'Not found' })).toBeNull()
    expect(currentTimeOf({ data: { id: 'evt-1' } })).toBeNull()
  })
})

describe('timeSeenSchema', () => {
  it('takes a time, one with no instants, or nothing, and no other key', () => {
    expect(timeSeenSchema.safeParse(SEEN).success).toBe(true)
    expect(timeSeenSchema.safeParse({ startAt: null, endAt: null, allDay: false }).success).toBe(
      true,
    )
    expect(timeSeenSchema.safeParse(undefined).success).toBe(true)
    expect(timeSeenSchema.safeParse({ ...SEEN, title: 'x' }).success).toBe(false)
    expect(timeSeenSchema.safeParse({ ...SEEN, startAt: 'today' }).success).toBe(false)
  })
})

describe('timeRefusalText', () => {
  const current: EventTime = { startAt: at(8, 10), endAt: at(8, 11), allDay: false }

  it('says the stored time and that the change would end before it starts', () => {
    expect(timeRefusalText(current, 'ends-before-start', false)).toBe(
      'The time is now Thu, Jan 8, 10:00 AM - 11:00 AM. Your change would end before it starts.',
    )
  })

  it('reads the clock as the person set it, and names the end day when it is another', () => {
    const overnight = { ...current, startAt: at(8, 22), endAt: at(9, 6, 5) }
    expect(timeRefusalText(overnight, 'ends-before-start', true)).toContain(
      'Thu, Jan 8, 22:00 - Fri, Jan 9, 06:05.',
    )
  })

  it('says the series was not changed', () => {
    expect(timeRefusalText(current, 'series-shift', false)).toBe(
      'The time is now Thu, Jan 8, 10:00 AM - 11:00 AM, so the series was not changed. Check the time and save again.',
    )
  })

  it('says an event on another weekday was moved, an all-day one and one with no time too', () => {
    expect(timeRefusalText(current, 'other-weekday', false)).toBe(
      'The event was moved elsewhere to Thu, Jan 8, 10:00 AM - 11:00 AM. Nothing was saved. Check the day and save again.',
    )
    expect(timeRefusalText({ ...current, allDay: true }, 'other-weekday', false)).toContain(
      'to Thu, Jan 8, all day.',
    )
    expect(
      timeRefusalText({ startAt: null, endAt: null, allDay: false }, 'other-weekday', false),
    ).toContain('to no time.')
  })

  it('says nothing moved when All day changed under a drag', () => {
    expect(timeRefusalText({ ...current, allDay: true }, 'all-day-changed', false)).toBe(
      'The event is now Thu, Jan 8, all day. Nothing was moved.',
    )
  })
})
