import { describe, expect, it } from 'vitest'
import { deleteCardView, invalidChange, updateCardView } from '@/lib/chat/action-card-view'
import { contextClock } from '@/lib/chat/context-format'
import {
  MAX_COLOR_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_LOCATION_LENGTH,
  MAX_TITLE_LENGTH,
} from '@/lib/schemas/event'

// cybond-specs#52: the card shows what Confirm writes. Its words are built from
// the structured change merged over the stored event, in the user's zone, never
// from text the model wrote.
const ZONE = 'America/New_York'
const clock = contextClock(new Date('2027-03-01T12:00:00Z'), ZONE)

// Tue 2 Mar 2027, 09:00–10:00 in New York (UTC-5).
const TARGET = {
  title: 'Lantern walk',
  startAt: new Date('2027-03-02T14:00:00.000Z'),
  endAt: new Date('2027-03-02T15:00:00.000Z'),
  allDay: false,
  location: 'Old pier',
  description: null,
  color: null,
}

describe('deleteCardView and updateCardView', () => {
  it('shows a delete as the event it removes, at its current time', () => {
    expect(deleteCardView(TARGET, clock)).toEqual({
      action: 'Delete Lantern walk',
      date: '2027-03-02',
      time: '09:00–10:00',
    })
  })

  it('shows a move at its new time in the user zone and where it was', () => {
    const changes = { startAt: '2027-03-05T23:30:00.000Z', endAt: '2027-03-06T00:30:00.000Z' }
    expect(updateCardView(TARGET, changes, clock)).toEqual({
      action: 'Move Lantern walk',
      date: '2027-03-05',
      time: '18:30–19:30',
      detail: 'Was 2027-03-02 09:00–10:00',
    })
  })

  it('keeps the stored end when only the start moves, naming its day when it differs', () => {
    const view = updateCardView(TARGET, { startAt: '2027-03-01T22:00:00.000Z' }, clock)
    expect(view.date).toBe('2027-03-01')
    expect(view.time).toBe('17:00–2027-03-02 10:00')
  })

  it('names each other change, and calls a change that is not only a time a change', () => {
    const changes = {
      title: 'Lantern parade',
      location: '',
      description: 'Bring a torch',
      color: 'teal',
      status: 'completed' as const,
      addDetails: [{ id: 'n1' }, { id: 'n2' }],
    }
    expect(updateCardView(TARGET, changes, clock)).toEqual({
      action: 'Change Lantern walk',
      date: '2027-03-02',
      time: '09:00–10:00',
      detail:
        'Rename to Lantern parade · Clear location · Description: Bring a torch · Colour: teal · Mark done · Add 2 detail blocks',
    })
    const other = updateCardView(
      { ...TARGET, description: 'Old', location: null },
      { location: 'Harbour', description: '', status: 'pending', addDetails: [{ id: 'n1' }] },
      clock,
    )
    expect(other.detail).toBe(
      'Location: Harbour · Clear description · Mark not done · Add 1 detail block',
    )
  })

  it('shows an all-day event as all day, and an event with no start without a day or time', () => {
    const allDay = updateCardView(TARGET, { allDay: true }, clock)
    expect(allDay).toEqual({
      action: 'Move Lantern walk',
      date: '2027-03-02',
      time: 'all day',
      detail: 'Was 2027-03-02 09:00–10:00',
    })
    const undated = { ...TARGET, startAt: null, endAt: null }
    expect(updateCardView(undated, { title: 'Someday walk' }, clock)).toEqual({
      action: 'Change Lantern walk',
      detail: 'Rename to Someday walk',
    })
    expect(updateCardView(undated, { startAt: '2027-03-02T14:00:00.000Z' }, clock)).toEqual({
      action: 'Move Lantern walk',
      date: '2027-03-02',
      time: '09:00',
      detail: 'Was unscheduled',
    })
  })
})

describe('invalidChange', () => {
  it('passes a change the write would take', () => {
    expect(invalidChange(TARGET, { startAt: '2027-03-02T13:00:00.000Z' })).toBeNull()
    // A stored title past the cap stands in cut to it, as the write's merge does.
    const long = { ...TARGET, title: 'x'.repeat(MAX_TITLE_LENGTH + 1) }
    expect(invalidChange(long, { color: 'teal' })).toBeNull()
  })

  it('refuses a change the write would refuse, before any card is drawn', () => {
    expect(invalidChange(TARGET, { startAt: '2027-03-02T09:00' })).toMatch(/startAt/)
    expect(invalidChange(TARGET, { endAt: '2027-03-02T13:00:00.000Z' })).toMatch(
      /endAt must be after startAt/,
    )
    expect(invalidChange(TARGET, { title: '' })).toMatch(/Title required/)
  })

  it('holds an event that ends when it starts to the time rule only when its time changes', () => {
    const instant = { ...TARGET, endAt: TARGET.startAt }
    const at = TARGET.startAt.toISOString()
    expect(invalidChange(instant, { title: 'Lantern parade' })).toBeNull()
    expect(invalidChange(instant, { startAt: at, endAt: at })).toBeNull()
    expect(invalidChange(instant, { endAt: '2027-03-02T15:00:00.000Z' })).toBeNull()
    expect(invalidChange(instant, { startAt: '2027-03-02T16:00:00.000Z' })).toMatch(
      /endAt must be after startAt/,
    )
  })

  it.each([
    ['title', MAX_TITLE_LENGTH],
    ['color', MAX_COLOR_LENGTH],
    ['location', MAX_LOCATION_LENGTH],
    ['description', MAX_DESCRIPTION_LENGTH],
  ])('takes a proposed %s at the write cap and refuses one over it', (field, cap) => {
    expect(invalidChange(TARGET, { [field]: 'x'.repeat(cap) })).toBeNull()
    expect(invalidChange(TARGET, { [field]: 'x'.repeat(cap + 1) })).toContain(field)
  })
})
