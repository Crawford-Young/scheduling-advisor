import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  REMINDER_DISMISSALS_KEY,
  dismissReminder,
  isReminderDismissed,
  reminderDismissalKey,
} from './reminder-dismissals'

const REMINDER = { id: 'event-1', startAt: '2026-12-10T10:00:00.000Z' }
const NOW = new Date('2026-12-10T10:05:00.000Z')
const MS_PER_DAY = 24 * 60 * 60 * 1000

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('reminder dismissals', () => {
  it('keys a dismissal by event id and start', () => {
    expect(reminderDismissalKey(REMINDER)).toBe('event-1@2026-12-10T10:00:00.000Z')
  })

  it('remembers a dismissal on this device', () => {
    expect(isReminderDismissed(REMINDER)).toBe(false)
    dismissReminder(REMINDER, NOW)
    expect(isReminderDismissed(REMINDER)).toBe(true)
  })

  it('re-arms an event that moved', () => {
    dismissReminder(REMINDER, NOW)
    expect(isReminderDismissed({ ...REMINDER, startAt: '2026-12-10T12:00:00.000Z' })).toBe(false)
  })

  it('keeps other dismissals when adding one', () => {
    dismissReminder(REMINDER, NOW)
    dismissReminder({ id: 'event-2', startAt: REMINDER.startAt }, NOW)
    expect(isReminderDismissed(REMINDER)).toBe(true)
    expect(isReminderDismissed({ id: 'event-2', startAt: REMINDER.startAt })).toBe(true)
  })

  it('drops dismissals of events that started over a week ago', () => {
    const old = { id: 'event-old', startAt: '2026-12-01T10:00:00.000Z' }
    dismissReminder(old, new Date('2026-12-01T10:05:00.000Z'))
    dismissReminder(REMINDER, new Date(NOW.getTime() + MS_PER_DAY))
    expect(isReminderDismissed(old)).toBe(false)
    expect(isReminderDismissed(REMINDER)).toBe(true)
  })

  it('reads a corrupt stored value as nothing dismissed', () => {
    window.localStorage.setItem(REMINDER_DISMISSALS_KEY, '{not json')
    expect(isReminderDismissed(REMINDER)).toBe(false)
    window.localStorage.setItem(REMINDER_DISMISSALS_KEY, '"a string"')
    expect(isReminderDismissed(REMINDER)).toBe(false)
    window.localStorage.setItem(REMINDER_DISMISSALS_KEY, '{"x@y":"not a number"}')
    dismissReminder(REMINDER, NOW)
    expect(isReminderDismissed(REMINDER)).toBe(true)
  })

  it('never throws when storage is unavailable', () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(isReminderDismissed(REMINDER)).toBe(false)
    expect(() => dismissReminder(REMINDER, NOW)).not.toThrow()
  })
})
