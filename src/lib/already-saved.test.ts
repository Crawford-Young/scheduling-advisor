import { describe, expect, it } from 'vitest'
import { ALREADY_SAVED, alreadySavedText, type StoredFields } from './already-saved'

const STORED: StoredFields = {
  title: 'Swim team',
  startAt: new Date(2026, 6, 6, 9),
  endAt: new Date(2026, 6, 6, 10),
  allDay: false,
  location: null,
  description: 'x'.repeat(100),
  color: 'blue',
  visibility: 'busy',
  locationVisible: true,
  descriptionVisible: false,
  fixed: true,
  tracked: false,
  weeklyTarget: 3,
  details: [{ id: 'b1', kind: 'note', text: 'Cap', shared: true }],
  remindMinutesBefore: 10,
}
const text = (differing: readonly string[], stored: object = {}): string | null =>
  alreadySavedText({ error: ALREADY_SAVED, stored: { ...STORED, ...stored }, differing }, false)

describe('alreadySavedText', () => {
  it('names each stored value that differs, one line each', () => {
    expect(text(['title', 'startAt', 'endAt', 'visibility', 'locationVisible'])).toBe(
      [
        ALREADY_SAVED,
        'Stored title: Swim team.',
        'Stored time: Mon, Jul 6, 9:00 AM - 10:00 AM.',
        'Stored visibility: Busy (time only).',
        'Stored location sharing: Shared.',
      ].join('\n'),
    )
  })

  it.each([
    ['location', {}, 'location: none'],
    ['location', { location: 'Pool 2' }, 'location: Pool 2'],
    ['description', {}, `description: ${'x'.repeat(60)}…`],
    ['color', {}, 'color: blue'],
    ['descriptionVisible', {}, 'description sharing: Hidden'],
    ['fixed', {}, 'Fixed: on'],
    ['tracked', {}, 'tracking: off'],
    ['weeklyTarget', {}, 'weekly target: 3'],
    ['details', {}, 'details: 1 in all, 1 shared'],
    ['remindMinutesBefore', {}, 'reminder: 10 min before'],
    ['remindMinutesBefore', { remindMinutesBefore: null }, 'reminder: none'],
    ['allDay', { startAt: null, endAt: null }, 'time: no time'],
  ])('words %s', (field, stored, words) => {
    expect(text([field], stored)).toBe(`${ALREADY_SAVED}\nStored ${words}.`)
  })

  it('has no words for another answer', () => {
    expect(alreadySavedText({ error: 'Not found' }, false)).toBeNull()
  })
})
