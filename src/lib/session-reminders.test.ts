import { describe, expect, it } from 'vitest'
import {
  MAX_REMIND_MINUTES_BEFORE,
  dueRemindersSchema,
  isReminderDue,
  toDueReminder,
  type ReminderCandidate,
} from './session-reminders'

const START = new Date('2026-12-10T10:00:00.000Z')
const END = new Date('2026-12-10T11:00:00.000Z')
const MS_PER_MINUTE = 60_000

function minutesFromStart(minutes: number): Date {
  return new Date(START.getTime() + minutes * MS_PER_MINUTE)
}

function candidate(overrides: Partial<ReminderCandidate> = {}): ReminderCandidate {
  return {
    id: 'event-1',
    title: 'Strength',
    startAt: START,
    endAt: END,
    allDay: false,
    status: 'pending',
    remindMinutesBefore: 10,
    ...overrides,
  }
}

describe('isReminderDue', () => {
  it('is due from the moment the lead window opens', () => {
    expect(isReminderDue(candidate(), minutesFromStart(-10))).toBe(true)
  })

  it('is due while the event runs', () => {
    expect(isReminderDue(candidate(), minutesFromStart(30))).toBe(true)
  })

  it('is not due before the lead window opens', () => {
    expect(isReminderDue(candidate(), new Date(minutesFromStart(-10).getTime() - 1))).toBe(false)
  })

  it('is not due once the event has ended', () => {
    expect(isReminderDue(candidate(), END)).toBe(false)
  })

  it('treats a lead of 0 as at start', () => {
    const row = candidate({ remindMinutesBefore: 0 })
    expect(isReminderDue(row, new Date(START.getTime() - 1))).toBe(false)
    expect(isReminderDue(row, START)).toBe(true)
  })

  it('excludes an event with no lead time (Off)', () => {
    expect(isReminderDue(candidate({ remindMinutesBefore: null }), START)).toBe(false)
  })

  it('excludes an all-day event', () => {
    expect(isReminderDue(candidate({ allDay: true }), START)).toBe(false)
  })

  it('excludes an event with no start', () => {
    expect(isReminderDue(candidate({ startAt: null }), START)).toBe(false)
  })

  it('excludes an event with no end', () => {
    expect(isReminderDue(candidate({ endAt: null }), START)).toBe(false)
  })

  it('excludes a completed event', () => {
    expect(isReminderDue(candidate({ status: 'completed' }), START)).toBe(false)
  })

  it('caps the window at the longest lead time on offer', () => {
    expect(MAX_REMIND_MINUTES_BEFORE).toBe(60)
  })
})

describe('toDueReminder', () => {
  it('builds the client shape field by field with ISO times', () => {
    const row = { ...candidate(), userId: 'user-1', reminderSentAt: null }
    expect(toDueReminder(row)).toEqual({
      id: 'event-1',
      title: 'Strength',
      startAt: '2026-12-10T10:00:00.000Z',
      endAt: '2026-12-10T11:00:00.000Z',
    })
  })

  it('returns null for a row with no time', () => {
    expect(toDueReminder(candidate({ startAt: null }))).toBeNull()
    expect(toDueReminder(candidate({ endAt: null }))).toBeNull()
  })
})

describe('dueRemindersSchema', () => {
  const due = {
    id: 'event-1',
    title: 'Strength',
    startAt: '2026-07-13T10:00:00.000Z',
    endAt: '2026-07-13T11:00:00.000Z',
  }

  it('accepts the list the due route answers', () => {
    expect(dueRemindersSchema.parse([due])).toEqual([due])
  })

  it.each([
    ['a start that is not a date', [{ ...due, startAt: 'soon' }]],
    ['an end that is not a date', [{ ...due, endAt: '' }]],
    ['a missing title', [{ ...due, title: undefined }]],
    ['an error body', { error: 'Unauthorized' }],
  ])('refuses %s', (_, body) => {
    expect(dueRemindersSchema.safeParse(body).success).toBe(false)
  })
})
