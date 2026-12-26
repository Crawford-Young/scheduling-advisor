import { describe, expect, it } from 'vitest'
import {
  CALENDAR_PROVIDERS,
  PROVIDER_NAMES,
  calendarIdAt,
  providerOf,
  storedCalendarId,
} from '@/lib/calendar-provider'

describe('a stored calendar id names its provider (cybond-specs#62)', () => {
  it.each([
    ['person@example.com', 'google'],
    ['en.usa#holiday@group.v.calendar.google.com', 'google'],
    ['', 'google'],
    ['Outlook:abc', 'google'],
    ['my-outlook:abc', 'google'],
    ['outlook:AAMkAGI2', 'outlook'],
    ['outlook:', 'outlook'],
  ] as const)('%s belongs to %s', (calendarId, provider) => {
    expect(providerOf(calendarId)).toBe(provider)
  })

  it('stores a Google id as it is, and marks an Outlook one', () => {
    expect(storedCalendarId('google', 'person@example.com')).toBe('person@example.com')
    expect(storedCalendarId('outlook', 'AAMkAGI2')).toBe('outlook:AAMkAGI2')
  })

  it.each([
    ['google', 'person@example.com'],
    ['outlook', 'AAMkAGI2='],
    ['outlook', 'outlook:AAMk'],
  ] as const)('reads back the id %s itself uses', (provider, id) => {
    const stored = storedCalendarId(provider, id)

    expect(providerOf(stored)).toBe(provider)
    expect(calendarIdAt(provider, stored)).toBe(id)
  })

  it.each([
    ['google', 'outlook:AAMkAGI2'],
    ['outlook', 'person@example.com'],
  ] as const)('never sends %s another provider’s calendar id', (provider, stored) => {
    expect(() => calendarIdAt(provider, stored)).toThrow(`Not a calendar of ${provider}`)
  })

  it('names every provider for the person', () => {
    expect(CALENDAR_PROVIDERS.map((provider) => PROVIDER_NAMES[provider])).toEqual([
      'Google',
      'Outlook',
    ])
  })
})
