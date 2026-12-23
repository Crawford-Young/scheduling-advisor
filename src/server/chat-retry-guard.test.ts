import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/server/queries/chat-retry', () => ({
  readChangesSince: vi.fn(),
  savedEventSince: vi.fn(),
  savedSeriesSince: vi.fn(),
  savedMeasureEntrySince: vi.fn(),
  eventUpdatedAt: vi.fn(),
}))
vi.mock('@/server/queries/goals', () => ({ getUnitPrefs: vi.fn() }))

import { createTurnRefs } from '@/lib/chat/turn-refs'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import { buildRetryNote, savedEntry } from '@/server/chat-retry-guard'
import { readChangesSince, savedMeasureEntrySince } from '@/server/queries/chat-retry'
import { getUnitPrefs } from '@/server/queries/goals'

const SINCE = new Date('2026-06-08T11:55:00Z')
const NONE = { events: [], series: [], measureEntries: [] }

function turn() {
  const refs = createTurnRefs()
  // The context block was built first: it gave out e1 and s1.
  refs.events.refFor('shown-event')
  refs.series.refFor('shown-series')
  return { userId: 'u1', since: SINCE, timeZone: 'America/New_York', refs }
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('buildRetryNote', () => {
  it('lists each change since the question by its ref in the turn, amounts in the own units', async () => {
    vi.mocked(getUnitPrefs).mockResolvedValue({ ...DEFAULT_UNIT_PREFS, massUnit: 'kg' })
    vi.mocked(readChangesSince).mockResolvedValue({
      events: [
        {
          id: 'shown-event',
          title: 'Lunch',
          startAt: new Date('2026-06-08T16:00:00Z'),
          allDay: false,
          seriesId: null,
          change: 'changed',
        },
        {
          id: 'new-event',
          title: 'Swim',
          startAt: new Date('2026-06-09T11:00:00Z'),
          allDay: false,
          seriesId: null,
          change: 'added',
        },
      ],
      series: [
        {
          id: 'new-series',
          title: 'Reading',
          freq: 'daily',
          weekdays: null,
          dayOfMonth: null,
          nthOrdinal: null,
          nthWeekday: null,
          month: null,
          startMinutes: 1200,
          durationMin: 30,
          until: null,
        },
      ],
      measureEntries: [
        {
          id: 'm1',
          measureName: 'Weight',
          dimension: 'mass',
          freeUnit: null,
          value: 80,
          localDate: '2026-06-08',
        },
      ],
    })
    const retry = turn()

    const note = await buildRetryNote(retry)

    expect(readChangesSince).toHaveBeenCalledWith('u1', SINCE)
    expect(note).toContain('[e1] Lunch · 2026-06-08 12:00 — changed')
    expect(note).toContain('[e2] Swim · 2026-06-09 07:00 — added')
    expect(note).toMatch(/\[s2\] Reading — .*20:00.* — added/)
    expect(note).toMatch(/Weight: 80(\.0)? kg on 2026-06-08 — logged/)
    expect(retry.refs.events.idFor('e2')).toBe('new-event')
  })

  it('says so when nothing changed, and reads no units', async () => {
    vi.mocked(readChangesSince).mockResolvedValue(NONE)

    expect(await buildRetryNote(turn())).toContain('since this question: none.')
    expect(getUnitPrefs).not.toHaveBeenCalled()
  })
})

describe('savedEntry', () => {
  it('looks for nothing when the value has no canonical form', async () => {
    const measure = { id: 'm1', name: 'Weight', dimension: 'mass', freeUnit: null } as const
    const proposal = {
      measureId: 'm1',
      measureName: 'Weight',
      value: 80,
      date: '2026-06-08',
      amount: '80',
    }

    expect(await savedEntry(turn(), measure, proposal)).toBeNull()
    expect(savedMeasureEntrySince).not.toHaveBeenCalled()
  })
})
