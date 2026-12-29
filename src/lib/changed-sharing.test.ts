import { describe, expect, it } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import {
  changedDetails,
  changedSharing,
  keepStoredShared,
  keptPrivate,
  sharedChanges,
  sharingSeed,
  type SharingSeed,
} from './changed-sharing'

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

const block = (id: string, shared: boolean, text = `Text ${id}`): DetailBlock => ({
  id,
  kind: 'note',
  text,
  shared,
})

/** A block stored before the flag existed. */
const unflagged = (id: string): DetailBlock => {
  const stored: Partial<DetailBlock> = block(id, false)
  delete stored.shared
  return stored as DetailBlock
}

describe('sharedChanges', () => {
  it('names the blocks whose Shared differs from what the form opened with, in either direction', () => {
    const opened = [block('n1', true), block('n2', false), block('n3', true)]
    const list = [block('n3', true, 'New text'), block('n2', true), block('n1', false)]

    expect(sharedChanges(list, opened)).toEqual(['n2', 'n1'])
  })

  it('names no new block and no removed one', () => {
    expect(sharedChanges([block('new', true)], [block('n1', true)])).toEqual([])
  })

  it('reads a block with no flag as not shared', () => {
    expect(sharedChanges([block('n1', false)], [unflagged('n1')])).toEqual([])
    expect(sharedChanges([block('n1', true)], [unflagged('n1')])).toEqual(['n1'])
  })
})

describe('changedDetails', () => {
  it('sends no key for a list the form left alone', () => {
    expect(Object.keys(changedDetails(undefined, [block('n1', true)]))).toEqual([])
  })

  it('sends the list with the blocks whose Shared changed, an empty list for none', () => {
    const opened = [block('n1', true)]
    const retexted = [block('n1', true, 'New text')]

    expect(changedDetails(retexted, opened)).toEqual({
      details: retexted,
      detailsSharedChanged: [],
      detailsBase: { opened: ['n1'], edited: ['n1'] },
    })
    expect(changedDetails([block('n1', false)], opened)).toEqual({
      details: [block('n1', false)],
      detailsSharedChanged: ['n1'],
      detailsBase: { opened: ['n1'], edited: [] },
    })
  })
})

describe('keepStoredShared', () => {
  const stored = [block('n1', false), block('n2', true), unflagged('n4')]

  it('keeps the stored flag of a block the form did not change, its text and order as sent', () => {
    const sent = [block('n2', false, 'Two'), block('n4', true), block('n1', true, 'One')]

    expect(keepStoredShared(sent, stored, [])).toEqual([
      block('n2', true, 'Two'),
      block('n4', false),
      block('n1', false, 'One'),
    ])
  })

  it('takes the sent flag of a changed block and of one not stored', () => {
    const sent = [block('n1', true), block('new', true)]

    expect(keepStoredShared(sent, stored, ['n1'])).toEqual(sent)
  })

  it('puts no removed block back', () => {
    expect(keepStoredShared([], stored, [])).toEqual([])
  })

  it('takes the list as sent when the save names no changes', () => {
    const sent = [block('n1', true)]

    expect(keepStoredShared(sent, stored, undefined)).toBe(sent)
  })
})

describe('keptPrivate', () => {
  it('sends private when the person pressed Keep private', () => {
    expect(keptPrivate({ keepPrivate: true })).toEqual({ visibility: 'private' })
  })

  it.each([{}, { keepPrivate: false }])('sends nothing for %j', (values) => {
    expect(keptPrivate(values)).toEqual({})
  })
})
