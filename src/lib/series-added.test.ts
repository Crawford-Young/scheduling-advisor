import { describe, expect, it } from 'vitest'
import {
  addRefusalOf,
  addedCountLine,
  addedKeptLine,
  addToSeriesSchema,
  takeOutOfSeriesSchema,
  undoAddToSeriesSchema,
  type AddCandidate,
} from '@/lib/series-added'

const NOW = new Date('2026-03-02T12:00:00.000Z')
const ID = 'aaaaaaaa-0000-4000-8000-000000000001'
const CAN: AddCandidate = {
  title: 'Pool party',
  startAt: new Date('2026-03-03T12:00:00.000Z'),
  status: 'pending',
  inSeries: false,
  checkedIn: false,
  linked: false,
}

describe('addRefusalOf', () => {
  it('lets an upcoming one-off be added', () => {
    expect(addRefusalOf(CAN, NOW)).toBeNull()
  })

  it.each([
    [{ inSeries: true }, '“Pool party” is already in a series.'],
    [
      { linked: true },
      "“Pool party” comes from Google Calendar, so it can't be added to a series.",
    ],
    [{ status: 'completed' }, '“Pool party” is already done.'],
    [{ startAt: null }, '“Pool party” has no date yet. Give it one first.'],
    [{ startAt: NOW }, '“Pool party” has already started.'],
    [{ checkedIn: true }, '“Pool party” already has a check-in.'],
  ] as const)('refuses %o in one sentence', (change, sentence) => {
    expect(addRefusalOf({ ...CAN, ...change }, NOW)).toBe(sentence)
  })
})

describe('the inputs', () => {
  it('take ids and nothing else', () => {
    expect(addToSeriesSchema.safeParse({ seriesId: ID, eventIds: [ID] }).success).toBe(true)
    expect(addToSeriesSchema.safeParse({ seriesId: ID, eventIds: [] }).success).toBe(false)
    expect(addToSeriesSchema.safeParse({ seriesId: ID, eventIds: [ID], userId: 'x' }).success).toBe(
      false,
    )
    expect(undoAddToSeriesSchema.safeParse({ mergeId: ID }).success).toBe(true)
    expect(undoAddToSeriesSchema.safeParse({ mergeId: ID, userId: 'x' }).success).toBe(false)
    expect(takeOutOfSeriesSchema.safeParse({ eventId: ID }).success).toBe(true)
    expect(takeOutOfSeriesSchema.safeParse({ eventId: 'x' }).success).toBe(false)
  })
})

describe('the delete question’s lines', () => {
  it('counts the added events', () => {
    expect(addedCountLine(1)).toBe('You added 1 event to this series.')
    expect(addedCountLine(3)).toBe('You added 3 events to this series.')
  })

  it.each([
    [[], null],
    [['A'], '“A” stays either way.'],
    [['A', 'B'], '“A” and “B” stay either way.'],
    [['A', 'B', 'C'], '“A”, “B” and “C” stay either way.'],
    [['A', 'B', 'C', 'D', 'E'], '“A”, “B”, “C” and 2 more stay either way.'],
  ])('names the ones kept: %j', (kept, line) => {
    expect(addedKeptLine(kept)).toBe(line)
  })
})
