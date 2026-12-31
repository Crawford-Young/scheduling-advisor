import { describe, expect, it, afterEach } from 'vitest'
import { localEndOfDay } from '@/lib/local-end-of-day'
import {
  eventSeriesInput,
  oneOffEventInput,
  proposalInstant,
  proposalTimeLabel,
  recurrenceWords,
  seriesSlotFields,
  seriesUntil,
} from '@/lib/chat/proposal-series'

const HOST_ZONE = process.env['TZ']

afterEach(() => {
  if (HOST_ZONE === undefined) delete process.env['TZ']
  else process.env['TZ'] = HOST_ZONE
})

describe('proposalInstant', () => {
  it.each([
    ['a summer time', '2027-07-05', '18:00', 'America/New_York', '2027-07-05T22:00:00.000Z'],
    ['a winter time', '2027-01-05', '18:00', 'America/New_York', '2027-01-05T23:00:00.000Z'],
    ['the end of a day', '2027-01-31', '24:00', 'Asia/Tokyo', '2027-01-31T15:00:00.000Z'],
    // The clocks go back at 02:00: 01:30 comes twice, and the first one counts.
    ['a repeated time', '2027-11-07', '01:30', 'America/New_York', '2027-11-07T05:30:00.000Z'],
  ])('reads %s in the zone it is given', (_, date, time, zone, instant) => {
    expect(proposalInstant(date, time, zone).toISOString()).toBe(instant)
  })
})

describe('seriesSlotFields', () => {
  it('anchors the typed slot in the zone it is given', () => {
    expect(seriesSlotFields('2027-07-05', '18:30', 45, 'America/New_York')).toEqual({
      startMinutes: 1110,
      durationMin: 45,
      timeZone: 'America/New_York',
      anchorStartAt: '2027-07-05T22:30:00.000Z',
    })
  })

  it('keeps the typed slot of a start the spring change skips, anchored past it', () => {
    expect(seriesSlotFields('2027-03-14', '02:30', 30, 'America/New_York')).toMatchObject({
      startMinutes: 150,
      anchorStartAt: '2027-03-14T07:00:00.000Z',
    })
  })
})

describe('seriesUntil', () => {
  it('has no end without a count', () => {
    expect(seriesUntil('2027-07-05', 'weekly', undefined, 'America/New_York')).toBeNull()
  })

  it('ends with the last day of the count', () => {
    expect(seriesUntil('2027-07-05', 'weekly', 2, 'America/New_York')?.toISOString()).toBe(
      '2027-07-19T03:59:59.999Z',
    )
  })

  // A day that ends in a skipped hour (Nuuk), in a repeated one (Santiago), and
  // days whose next midnight is skipped (Beirut) or repeated (Havana).
  it.each([
    ['America/Nuuk', '2027-03-27'],
    ['America/Santiago', '2027-04-03'],
    ['Asia/Beirut', '2027-03-27'],
    ['America/Havana', '2027-11-06'],
    ['America/New_York', '2027-11-07'],
  ])('ends a day in %s where the event form ends it', (zone, day) => {
    process.env['TZ'] = zone
    const shown = localEndOfDay(day).toISOString()
    process.env['TZ'] = 'Asia/Tokyo'
    expect(seriesUntil(day, 'daily', 1, zone)?.toISOString()).toBe(shown)
  })
})

describe('oneOffEventInput', () => {
  const PROPOSAL = { title: 'Practice', date: '2027-07-07', start: '18:00', end: '24:00' }

  it('reads the times in the zone it is given', () => {
    expect(oneOffEventInput(PROPOSAL, 'Asia/Tokyo')).toEqual({
      title: 'Practice',
      startAt: '2027-07-07T09:00:00.000Z',
      endAt: '2027-07-07T15:00:00.000Z',
    })
  })

  it('takes what a template gave along', () => {
    const extras = { description: 'Scales', color: null, details: [] }
    expect(oneOffEventInput({ ...PROPOSAL, ...extras }, 'Asia/Tokyo')).toMatchObject(extras)
  })
})

describe('eventSeriesInput', () => {
  const PROPOSAL = {
    title: 'Practice',
    date: '2027-07-07',
    start: '18:00',
    end: '18:45',
  } as const

  it('repeats weekly on the days that were named', () => {
    expect(
      eventSeriesInput(
        {
          ...PROPOSAL,
          recurrence: 'weekly',
          recurrenceDays: ['Mon', 'Wed'],
          recurrenceCount: 1,
          description: 'Scales',
          color: null,
          details: [],
        },
        'America/New_York',
      ),
    ).toEqual({
      title: 'Practice',
      description: 'Scales',
      color: null,
      details: [],
      freq: 'weekly',
      weekdays: [1, 3],
      startMinutes: 1080,
      durationMin: 45,
      timeZone: 'America/New_York',
      anchorStartAt: '2027-07-07T22:00:00.000Z',
      until: new Date('2027-07-14T03:59:59.999Z'),
    })
  })

  it.each([undefined, []])('repeats weekly on the weekday of its date with days %j', (days) => {
    const input = eventSeriesInput(
      { ...PROPOSAL, recurrence: 'weekly', ...(days !== undefined && { recurrenceDays: days }) },
      'Pacific/Kiritimati',
    )
    expect(input).toMatchObject({ freq: 'weekly', weekdays: [3], until: null })
  })

  it('repeats monthly on the day of its date', () => {
    const input = eventSeriesInput({ ...PROPOSAL, recurrence: 'monthly' }, 'America/New_York')
    expect(input).toMatchObject({ freq: 'monthly', dayOfMonth: 7 })
    expect(input).not.toHaveProperty('weekdays')
  })

  it('repeats daily with no day of its own', () => {
    const input = eventSeriesInput({ ...PROPOSAL, recurrence: 'daily' }, 'America/New_York')
    expect(input).toMatchObject({ freq: 'daily' })
    expect(input).not.toHaveProperty('weekdays')
    expect(input).not.toHaveProperty('dayOfMonth')
  })
})

describe('the words of a proposal', () => {
  it('names how often it repeats', () => {
    expect(recurrenceWords('weekly', ['Fri', 'Mon'], 1)).toBe('Repeats weekly · Mon · Fri · 1 week')
    expect(recurrenceWords('daily', undefined, 3)).toBe('Repeats daily · 3 days')
    expect(recurrenceWords('monthly', undefined, undefined)).toBe('Repeats monthly')
  })

  it.each([
    [false, 'Wed, Jul 7 · 6:00 PM – 12:00 AM'],
    [true, 'Wed, Jul 7 · 18:00 – 24:00'],
  ])('names its day and times with use24h %s', (use24h, words) => {
    const clock = { now: new Date('2027-07-01T12:00:00Z'), use24h }
    expect(proposalTimeLabel('2027-07-07', '18:00', '24:00', 'Asia/Tokyo', clock)).toBe(words)
  })

  it('names the year when it is not the one the zone is in', () => {
    // Already 2028 in Tokyo.
    const clock = { now: new Date('2027-12-31T20:00:00Z'), use24h: true }
    expect(proposalTimeLabel('2028-01-03', '08:00', '09:00', 'Asia/Tokyo', clock)).toBe(
      'Mon, Jan 3 · 08:00 – 09:00',
    )
    expect(proposalTimeLabel('2028-01-03', '08:00', '09:00', 'America/New_York', clock)).toBe(
      'Mon, Jan 3, 2028 · 08:00 – 09:00',
    )
  })
})
