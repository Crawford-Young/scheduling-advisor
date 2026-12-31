import { describe, expect, it } from 'vitest'
import {
  MAX_DAY_EVENTS,
  WHOLE_EVENT_ITEM_ID,
  answerableEvents,
  buildReflectionPrompt,
  dailyCheckInTitle,
  formatDayLabel,
  formatEventTime,
  isDayCheckedIn,
  readWholeEventCheckIn,
  saveDayCheckInSchema,
  sessionAnswer,
  storedCheckInAnswer,
  toReflectionEvent,
  wholeEventResults,
  zonedDayBounds,
  type DayReflection,
} from './day-check-in'
import { MAX_NOTE_LENGTH } from '@/lib/schemas/session-plan'
import { DAY_RATINGS, DAY_RATING_LABELS } from '@/lib/day-rating'

const EVENT_A = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const EVENT_B = '1c9e2b7a-3d4f-4a5b-8c6d-7e8f9a0b1c2d'

describe('zonedDayBounds', () => {
  it('is the viewer’s own midnight to midnight, not the host’s', () => {
    // 03:00 UTC on Dec 8 is still Dec 7 in New York (UTC-5).
    const bounds = zonedDayBounds(new Date('2026-12-08T03:00:00Z'), 'America/New_York')
    expect(bounds.start.toISOString()).toBe('2026-12-07T05:00:00.000Z')
    expect(bounds.end.toISOString()).toBe('2026-12-08T05:00:00.000Z')
  })

  it('is 23 hours on a spring-forward day', () => {
    const bounds = zonedDayBounds(new Date('2026-03-08T15:00:00Z'), 'America/New_York')
    expect(bounds.end.getTime() - bounds.start.getTime()).toBe(23 * 60 * 60 * 1000)
  })

  it('is the UTC day in UTC', () => {
    const bounds = zonedDayBounds(new Date('2026-12-07T23:59:00Z'), 'UTC')
    expect(bounds.start.toISOString()).toBe('2026-12-07T00:00:00.000Z')
    expect(bounds.end.toISOString()).toBe('2026-12-08T00:00:00.000Z')
  })
})

describe('labels', () => {
  it('names the day in the viewer’s zone', () => {
    expect(formatDayLabel(new Date('2026-12-08T03:00:00Z'), 'America/New_York')).toBe(
      'Monday, December 7',
    )
  })

  it('formats a timed event’s start with plain spaces', () => {
    expect(
      formatEventTime(new Date('2026-12-07T14:30:00Z'), false, 'America/New_York', false),
    ).toBe('9:30 AM')
  })

  it('formats it on the 24-hour clock when the viewer chose that', () => {
    const at = (iso: string): string => formatEventTime(new Date(iso), false, 'UTC', true)
    expect(at('2026-12-07T15:15:00Z')).toBe('15:15')
    expect(at('2026-12-07T09:05:00Z')).toBe('09:05')
    expect(at('2026-12-07T00:05:00Z')).toBe('00:05')
  })

  it('reads an all-day event as All day', () => {
    expect(formatEventTime(new Date('2026-12-07T05:00:00Z'), true, 'America/New_York', false)).toBe(
      'All day',
    )
  })

  it('titles the chat with the viewer’s date, like other daily check-ins', () => {
    expect(dailyCheckInTitle(new Date('2026-12-08T03:00:00Z'), 'America/New_York')).toBe(
      'December 7, 2026 daily check-in',
    )
  })
})

describe('saveDayCheckInSchema', () => {
  it('accepts did and didn’t answers with an optional note, trimmed', () => {
    const parsed = saveDayCheckInSchema.parse({
      entries: [
        { eventId: EVENT_A, answer: 'did', note: '  felt strong  ' },
        { eventId: EVENT_B, answer: 'didnt' },
      ],
    })
    expect(parsed.entries[0]!.note).toBe('felt strong')
    expect(parsed.entries[1]!.note).toBeUndefined()
  })

  it('rejects an extra key such as userId', () => {
    expect(
      saveDayCheckInSchema.safeParse({
        entries: [{ eventId: EVENT_A, answer: 'did' }],
        userId: 'someone-else',
      }).success,
    ).toBe(false)
    expect(
      saveDayCheckInSchema.safeParse({
        entries: [{ eventId: EVENT_A, answer: 'did', userId: 'someone-else' }],
      }).success,
    ).toBe(false)
  })

  it('rejects a malformed id, an unknown answer, an empty list and duplicates', () => {
    const bad = [
      { entries: [{ eventId: 'not-a-uuid', answer: 'did' }] },
      { entries: [{ eventId: EVENT_A, answer: 'maybe' }] },
      { entries: [] },
      {
        entries: [
          { eventId: EVENT_A, answer: 'did' },
          { eventId: EVENT_A, answer: 'didnt' },
        ],
      },
    ]
    for (const input of bad) expect(saveDayCheckInSchema.safeParse(input).success).toBe(false)
  })

  it('caps the list and the note', () => {
    const tooMany = Array.from({ length: MAX_DAY_EVENTS + 1 }, (_, i) => ({
      eventId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      answer: 'did',
    }))
    expect(saveDayCheckInSchema.safeParse({ entries: tooMany }).success).toBe(false)
    expect(
      saveDayCheckInSchema.safeParse({
        entries: [{ eventId: EVENT_A, answer: 'did', note: 'x'.repeat(MAX_NOTE_LENGTH + 1) }],
      }).success,
    ).toBe(false)
  })
})

describe('whole-event check-ins', () => {
  it('stores one result for the whole event: done, or skipped', () => {
    expect(wholeEventResults('did', 'felt strong')).toEqual([
      { itemId: WHOLE_EVENT_ITEM_ID, status: 'done', note: 'felt strong' },
    ])
    expect(wholeEventResults('didnt', undefined)).toEqual([
      { itemId: WHOLE_EVENT_ITEM_ID, status: 'skipped' },
    ])
    expect(wholeEventResults('didnt', '')).toEqual([
      { itemId: WHOLE_EVENT_ITEM_ID, status: 'skipped' },
    ])
  })

  it('reads its own shape back, and nothing else', () => {
    expect(readWholeEventCheckIn(null, wholeEventResults('did', 'ok'))).toEqual({
      answer: 'did',
      note: 'ok',
    })
    expect(readWholeEventCheckIn(null, wholeEventResults('didnt', undefined))).toEqual({
      answer: 'didnt',
      note: '',
    })
    // A session check-in names its route and its items.
    expect(readWholeEventCheckIn('main', wholeEventResults('did', undefined))).toBeNull()
    expect(readWholeEventCheckIn(null, [{ itemId: 'squat', status: 'done' }])).toBeNull()
    expect(
      readWholeEventCheckIn(null, [
        ...wholeEventResults('did', undefined),
        { itemId: 'squat', status: 'done' },
      ]),
    ).toBeNull()
  })

  it('reads a session check-in as did when anything was done or partly done', () => {
    expect(sessionAnswer([{ itemId: 'a', status: 'skipped' }])).toBe('didnt')
    expect(
      sessionAnswer([
        { itemId: 'a', status: 'skipped' },
        { itemId: 'b', status: 'partial' },
      ]),
    ).toBe('did')
  })
})

describe('buildReflectionPrompt', () => {
  const reflection: DayReflection = {
    dayLabel: 'Monday, December 7',
    date: '2026-12-07',
    rating: null,
    events: [
      {
        id: EVENT_A,
        title: 'Gym',
        timeLabel: '9:00 AM',
        answer: 'did',
        note: 'felt\n strong',
        checkedIn: true,
        sessionCheckIn: false,
      },
      {
        id: EVENT_B,
        title: 'Deep work',
        timeLabel: '2:00 PM',
        answer: 'didnt',
        note: '',
        checkedIn: true,
        sessionCheckIn: false,
      },
      {
        id: 'c',
        title: 'Review',
        timeLabel: 'All day',
        answer: null,
        note: '',
        checkedIn: false,
        sessionCheckIn: false,
      },
      {
        id: 'd',
        title: 'Errand',
        timeLabel: '5:00 PM',
        answer: 'did',
        note: '',
        checkedIn: false,
        sessionCheckIn: false,
      },
    ],
  }

  it('lists every event with what happened and asks for help going forward', () => {
    expect(buildReflectionPrompt(reflection)).toBe(
      [
        'Here is how my day went (Monday, December 7):',
        '- 9:00 AM Gym: did it. Note: felt strong',
        "- 2:00 PM Deep work: didn't do it.",
        '- All day Review: not checked in.',
        '- 5:00 PM Errand: not checked in.',
        '',
        'Help me improve my schedule going forward, and help me work through anything that frustrated me today.',
      ].join('\n'),
    )
  })

  it('reads a checked-in event with no readable answer as not checked in', () => {
    const prompt = buildReflectionPrompt({
      ...reflection,
      events: [{ ...reflection.events[0]!, answer: null }],
    })
    expect(prompt.split('\n')[1]).toBe('- 9:00 AM Gym: not checked in.')
  })

  it('still asks when the day had no events', () => {
    expect(buildReflectionPrompt({ ...reflection, events: [] })).toBe(
      [
        'Here is how my day went (Monday, December 7):',
        '- Nothing was on my calendar.',
        '',
        'Help me improve my schedule going forward, and help me work through anything that frustrated me today.',
      ].join('\n'),
    )
  })

  // cybond-specs#34: the day rating is private; Cy reads it only in a later,
  // user-asked slice. The seeded prompt is the same whatever the rating.
  it.each(DAY_RATINGS)('never includes the day rating (%i)', (rating) => {
    const prompt = buildReflectionPrompt({ ...reflection, rating })
    expect(prompt).toBe(buildReflectionPrompt(reflection))
    expect(prompt).not.toMatch(/\brat(ed|ing)\b|\/ ?5\b|\bof 5\b/i)
    expect(prompt).not.toContain(DAY_RATING_LABELS[rating])
  })
})

describe('toReflectionEvent', () => {
  it('labels the start on the viewer’s clock', () => {
    const at = { id: EVENT_A, title: 'Swim', startAt: new Date('2026-12-07T15:15:00Z') }
    expect(toReflectionEvent({ ...at, allDay: false }, null, 'UTC', true).timeLabel).toBe('15:15')
  })

  const row = {
    id: EVENT_A,
    title: 'Gym',
    startAt: new Date('2026-12-07T14:00:00Z'),
    allDay: false,
  }
  const base = { id: EVENT_A, title: 'Gym', timeLabel: '9:00 AM' }
  const zone = 'America/New_York'

  it('leaves an event with no check-in unanswered', () => {
    expect(toReflectionEvent(row, null, zone, false)).toEqual({
      ...base,
      answer: null,
      note: '',
      checkedIn: false,
      sessionCheckIn: false,
    })
  })

  it('reads a day check-in back with its note', () => {
    const checkIn = { routeId: null, results: wholeEventResults('didnt', 'too tired') }
    expect(toReflectionEvent(row, checkIn, zone, false)).toEqual({
      ...base,
      answer: 'didnt',
      note: 'too tired',
      checkedIn: true,
      sessionCheckIn: false,
    })
  })

  it('marks a session check-in read-only and answers it from its items', () => {
    const checkIn = { routeId: 'main', results: [{ itemId: 'squat', status: 'partial' as const }] }
    expect(toReflectionEvent(row, checkIn, zone, false)).toEqual({
      ...base,
      answer: 'did',
      note: '',
      checkedIn: true,
      sessionCheckIn: true,
    })
  })

  it('keeps an unreadable session check-in read-only but unanswered', () => {
    expect(toReflectionEvent(row, { routeId: 'main', results: null }, zone, false)).toEqual({
      ...base,
      answer: null,
      note: '',
      checkedIn: false,
      sessionCheckIn: true,
    })
  })

  it('treats an unreadable or foreign route-less row as unanswered', () => {
    const unanswered = {
      ...base,
      answer: null,
      note: '',
      checkedIn: false,
      sessionCheckIn: false,
    }
    expect(toReflectionEvent(row, { routeId: null, results: null }, zone, false)).toEqual(
      unanswered,
    )
    expect(
      toReflectionEvent(
        row,
        { routeId: null, results: [{ itemId: 'x', status: 'done' }] },
        zone,
        false,
      ),
    ).toEqual(unanswered)
  })
})

describe('storedCheckInAnswer', () => {
  it('is null with no check-in', () => {
    expect(storedCheckInAnswer(null)).toBeNull()
  })

  it("reads a day check-in's answer", () => {
    expect(storedCheckInAnswer({ routeId: null, results: wholeEventResults('did', 'ok') })).toBe(
      'did',
    )
    expect(storedCheckInAnswer({ routeId: null, results: wholeEventResults('didnt', '') })).toBe(
      'didnt',
    )
  })

  it('answers a session check-in from its items', () => {
    expect(
      storedCheckInAnswer({ routeId: 'main', results: [{ itemId: 'squat', status: 'partial' }] }),
    ).toBe('did')
    expect(
      storedCheckInAnswer({ routeId: 'main', results: [{ itemId: 'squat', status: 'skipped' }] }),
    ).toBe('didnt')
  })

  it('is null for an unreadable row or a route-less row of another shape', () => {
    expect(storedCheckInAnswer({ routeId: 'main', results: null })).toBeNull()
    expect(storedCheckInAnswer({ routeId: null, results: null })).toBeNull()
    expect(
      storedCheckInAnswer({ routeId: null, results: [{ itemId: 'x', status: 'done' }] }),
    ).toBeNull()
  })
})

describe('answerable events and the saved day', () => {
  const unanswered = {
    id: EVENT_A,
    title: 'Walk',
    timeLabel: '8:00 AM',
    answer: null,
    note: '',
    checkedIn: false,
    sessionCheckIn: false,
  } as const
  const session = {
    ...unanswered,
    id: EVENT_B,
    title: 'Gym',
    answer: 'did',
    checkedIn: true,
    sessionCheckIn: true,
  } as const

  it('answers every event a session check-in does not', () => {
    const day: DayReflection = {
      dayLabel: 'Monday, December 7',
      date: '2026-12-07',
      rating: null,
      events: [unanswered, session],
    }
    expect(answerableEvents(day)).toEqual([unanswered])
  })

  it('counts the day as checked in once any answerable event is saved', () => {
    expect(isDayCheckedIn([unanswered])).toBe(false)
    expect(isDayCheckedIn([unanswered, { ...unanswered, answer: 'did', checkedIn: true }])).toBe(
      true,
    )
    expect(isDayCheckedIn([])).toBe(false)
  })
})
