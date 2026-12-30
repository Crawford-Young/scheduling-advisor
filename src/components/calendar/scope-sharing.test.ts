import { beforeEach, describe, expect, it, vi } from 'vitest'

const { countOpenedSessions } = vi.hoisted(() => ({ countOpenedSessions: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ countOpenedSessions }))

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
  beforeEach(() => countOpenedSessions.mockReset())

  it('names what the series opens, and counts it from the event', async () => {
    countOpenedSessions.mockResolvedValue({ data: { count: 4 } })
    const fields = {
      visibility: 'friends',
      details: [note('n1', true), note('n2', false)],
    } as const
    const sharing = asked({ series: CLOSED, fields: { ...fields, details: [...fields.details] } })!

    const opened = { visibility: 'friends', sharedBlockIds: ['n1'] }
    expect(sharing).toMatchObject({ opened, level: 'friends', names: ['Note 1'] })
    expect(sharing.includesThis).toBe(false)
    expect(await sharing.count!()).toEqual({ data: { count: 4 } })
    expect(countOpenedSessions).toHaveBeenCalledWith({ ...IDS, ...opened })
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

  it('asks nothing for a save that opens neither', () => {
    expect(asked({ fields: { visibility: 'private', locationVisible: false } })).toBeUndefined()
    expect(asked({ series: CLOSED, event: CLOSED })).toBeUndefined()
  })
})
