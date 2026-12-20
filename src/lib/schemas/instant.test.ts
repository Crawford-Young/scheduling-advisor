import { describe, it, expect } from 'vitest'
import { instantSchema, hasStorableYear } from '@/lib/schemas/instant'
import { createSeriesSchema, createDaySeriesSchema } from '@/lib/schemas/series'
import { createEventSchema, updateEventSchema } from '@/lib/schemas/event'
import {
  updateSeriesOccurrencesSchema,
  updateSeriesDaySchema,
  moveEventsSchema,
} from '@/lib/schemas/event-bulk'

const YEAR_ZERO = '0000-06-01T10:00:00.000Z'
const YEAR_ONE = '0001-06-01T10:00:00.000Z'
const ID = crypto.randomUUID()

describe('instantSchema', () => {
  it('refuses year 0000, which Postgres has no row for', () => {
    expect(instantSchema.safeParse(YEAR_ZERO).success).toBe(false)
    expect(hasStorableYear(YEAR_ZERO)).toBe(false)
  })

  it('takes year 0001 and an ordinary instant', () => {
    expect(instantSchema.safeParse(YEAR_ONE).success).toBe(true)
    expect(instantSchema.safeParse('2027-08-01T10:00:00Z').success).toBe(true)
  })

  it('still refuses text that is not an instant', () => {
    expect(instantSchema.safeParse('not a time').success).toBe(false)
  })
})

describe('event schemas refuse a year Postgres cannot store', () => {
  it('createEventSchema refuses startAt and endAt in year 0000', () => {
    expect(createEventSchema.safeParse({ title: 'x', startAt: YEAR_ZERO }).success).toBe(false)
    expect(createEventSchema.safeParse({ title: 'x', endAt: YEAR_ZERO }).success).toBe(false)
    expect(createEventSchema.safeParse({ title: 'x', startAt: YEAR_ONE }).success).toBe(true)
  })

  it('updateEventSchema refuses year 0000 and keeps null', () => {
    expect(updateEventSchema.safeParse({ id: ID, startAt: YEAR_ZERO }).success).toBe(false)
    expect(updateEventSchema.safeParse({ id: ID, endAt: YEAR_ZERO }).success).toBe(false)
    expect(updateEventSchema.safeParse({ id: ID, startAt: null }).success).toBe(true)
  })

  it('the bulk schemas refuse year 0000 on either side of the pair, and take year 0001', () => {
    const later = '0001-06-01T11:00:00.000Z'
    const earlier = '0001-05-01T11:00:00.000Z'
    for (const schema of [updateSeriesOccurrencesSchema, updateSeriesDaySchema]) {
      const base = { eventId: ID, ...(schema === updateSeriesDaySchema ? { title: 'x' } : {}) }
      expect(schema.safeParse({ ...base, startAt: YEAR_ONE, endAt: later }).success).toBe(true)
      expect(schema.safeParse({ ...base, startAt: YEAR_ZERO, endAt: later }).success).toBe(false)
      expect(schema.safeParse({ ...base, startAt: earlier, endAt: YEAR_ZERO }).success).toBe(false)
    }
  })

  it('a move refuses year 0000', () => {
    const move = { id: ID, startAt: YEAR_ZERO, endAt: '0001-06-01T11:00:00.000Z' }
    expect(moveEventsSchema.safeParse({ moves: [move] }).success).toBe(false)
  })
})

describe('a non-instant string', () => {
  it('gets one issue, not the year message too', () => {
    const event = createEventSchema.safeParse({ title: 'x', startAt: 'garbage' })
    expect(!event.success && event.error.issues).toHaveLength(1)
    const instant = instantSchema.safeParse('garbage')
    expect(!instant.success && instant.error.issues).toHaveLength(1)
    const move = moveEventsSchema.safeParse({
      moves: [{ id: ID, startAt: 'garbage', endAt: YEAR_ONE }],
    })
    expect(!move.success && move.error.issues).toHaveLength(1)
  })
})

describe('a series date refuses year 0000', () => {
  const rule = {
    title: 'Run',
    startMinutes: 540,
    durationMin: 30,
    freq: 'daily',
  }
  const day = { title: 'Drag', startMinutes: 540, durationMin: 30, weekdays: [1], timeZone: 'UTC' }

  it('until and anchorStartAt on a series', () => {
    expect(createSeriesSchema.safeParse({ ...rule, until: YEAR_ONE }).success).toBe(true)
    expect(createSeriesSchema.safeParse({ ...rule, until: '0000-06-01T00:00:00Z' }).success).toBe(
      false,
    )
    expect(
      createSeriesSchema.safeParse({ ...rule, anchorStartAt: '0000-06-01T00:00:00Z' }).success,
    ).toBe(false)
  })

  it('until and anchorStartAt on a day series', () => {
    const ok = { ...day, anchorStartAt: '0001-06-01T10:00:00Z', until: '0001-06-01T11:00:00Z' }
    expect(createDaySeriesSchema.safeParse(ok).success).toBe(true)
    const zeroAnchor = { ...ok, anchorStartAt: '0000-06-01T10:00:00Z' }
    expect(createDaySeriesSchema.safeParse(zeroAnchor).success).toBe(false)
    const zeroUntil = { ...ok, until: '0000-06-01T11:00:00Z' }
    expect(createDaySeriesSchema.safeParse(zeroUntil).success).toBe(false)
  })
})
