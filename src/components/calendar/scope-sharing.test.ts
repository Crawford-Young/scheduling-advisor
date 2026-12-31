import { describe, expect, it } from 'vitest'

import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SharedParts } from '@/lib/sharing-strictness'
import { scopeSharing, type ScopeSharingInput } from './scope-sharing'

// What "All in series" would open: measured against the series, and against the
// edited event while it is still to come.

const note = (id: string, shared: boolean): DetailBlock => ({
  id,
  kind: 'note',
  text: 'Text',
  shared,
})
const CLOSED: SharedParts = {
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
  details: [note('n1', false), note('n2', false)],
}
const OPEN: SharedParts = {
  visibility: 'friends',
  locationVisible: true,
  descriptionVisible: true,
  details: [note('n1', true), note('n2', true)],
}
const IDS = { eventId: 'event-1', seriesId: 'series-1' }

function asked(over: Partial<ScopeSharingInput>): ReturnType<typeof scopeSharing> {
  return scopeSharing({ ...IDS, series: OPEN, event: OPEN, fields: {}, ...over })
}

describe('scopeSharing', () => {
  it('names what the series opens, and counts it from the event', () => {
    const fields = {
      visibility: 'friends',
      details: [note('n1', true), note('n2', false)],
    } as const
    const sharing = asked({ series: CLOSED, fields: { ...fields, details: [...fields.details] } })!

    const opened = { visibility: 'friends', sharedBlockIds: ['n1'] }
    expect(sharing).toMatchObject({ opened, level: 'friends', names: ['Note 1'] })
    expect(sharing.includesThis).toBe(false)
    expect(sharing.ask).toEqual({ ...IDS, ...opened })
  })

  it('counts with the level the save writes, a stricter one too, and with none it leaves', () => {
    const fields = { visibility: 'friends', locationVisible: true } as const
    const wide = { ...CLOSED, visibility: 'public' } as const
    const stricter = asked({ series: wide, event: null, fields })!
    expect(stricter.opened).toEqual({ locationVisible: true })
    expect(stricter.ask).toEqual({ ...IDS, visibility: 'friends', locationVisible: true })

    const shares = asked({ series: wide, event: null, fields: { locationVisible: true } })!
    expect(shares.ask).toEqual({ ...IDS, locationVisible: true })
  })

  it('names what only the event opens, while it is still to come', () => {
    const fields = { locationVisible: true }
    expect(asked({ event: CLOSED, fields })).toMatchObject({
      opened: { locationVisible: true },
      level: 'friends',
      names: ['location'],
      includesThis: true,
    })
    expect(asked({ event: null, fields })).toBeUndefined()
  })

  it('names the parts of both together', () => {
    const series = { ...OPEN, descriptionVisible: false, details: [note('n1', false)] }
    const event = { ...OPEN, visibility: 'busy', details: [note('n2', false)] } as const
    const fields = {
      visibility: 'friends',
      descriptionVisible: true,
      details: [note('n1', true), note('n2', true)],
    } as const
    expect(
      asked({ series, event, fields: { ...fields, details: [...fields.details] } }),
    ).toMatchObject({
      opened: { visibility: 'friends', descriptionVisible: true, sharedBlockIds: ['n1', 'n2'] },
      names: ['description', 'Note 1', 'Note 2'],
      includesThis: true,
    })
  })

  it('names a block that only one of the two opens', () => {
    const block = { details: [note('n1', true), note('n2', false)] }
    const rest = { ...OPEN, details: [note('n1', true), note('n2', false)] }
    const closed = { ...rest, details: [note('n1', false), note('n2', false)] }
    for (const [series, event] of [
      [closed, { ...rest, locationVisible: false }],
      [{ ...rest, locationVisible: false }, closed],
    ] as const) {
      expect(asked({ series, event, fields: { ...block, locationVisible: true } })!.opened).toEqual(
        { locationVisible: true, sharedBlockIds: ['n1'] },
      )
    }
    const both = { ...rest, locationVisible: false }
    expect(asked({ series: both, event: both, fields: { locationVisible: true } })!.opened).toEqual(
      { locationVisible: true },
    )
  })

  it('asks nothing for a save that opens neither', () => {
    expect(asked({ fields: { visibility: 'private', locationVisible: false } })).toBeUndefined()
    expect(asked({ series: CLOSED, event: CLOSED })).toBeUndefined()
  })
})
