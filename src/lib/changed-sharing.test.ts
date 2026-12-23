import { describe, expect, it } from 'vitest'
import { changedSharing, sharingSeed, type SharingSeed } from './changed-sharing'

// What an edit form sends of its three sharing fields: only those that differ
// from what it opened with.

const SEEDED: SharingSeed = {
  visibility: 'friends',
  locationVisible: true,
  descriptionVisible: false,
}

describe('sharingSeed', () => {
  it('takes the three sharing fields of a row and nothing else', () => {
    const row = { ...SEEDED, id: 'evt-1', title: 'Evening walk', details: [] }
    expect(sharingSeed(row)).toEqual(SEEDED)
  })
})

describe('changedSharing', () => {
  it('sends no key for a form left as it opened', () => {
    expect(Object.keys(changedSharing({ ...SEEDED }, SEEDED))).toEqual([])
  })

  it.each<{ readonly name: string; readonly change: Partial<SharingSeed> }>([
    { name: 'a looser level', change: { visibility: 'public' } },
    { name: 'a stricter level', change: { visibility: 'private' } },
    { name: 'the location switched off', change: { locationVisible: false } },
    { name: 'the description switched on', change: { descriptionVisible: true } },
  ])('sends $name alone', ({ change }) => {
    expect(changedSharing({ ...SEEDED, ...change }, SEEDED)).toEqual(change)
  })

  it('sends all three when all three changed', () => {
    const changed: SharingSeed = {
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: true,
    }
    expect(changedSharing(changed, SEEDED)).toEqual(changed)
  })

  it('sends no key for a field the form did not report', () => {
    expect(Object.keys(changedSharing({}, SEEDED))).toEqual([])
    expect(changedSharing({ locationVisible: false }, SEEDED)).toEqual({ locationVisible: false })
  })
})
