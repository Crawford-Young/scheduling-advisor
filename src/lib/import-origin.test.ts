import { describe, expect, it } from 'vitest'
import {
  changedZoneSkips,
  googleDay,
  importKey,
  importSkip,
  importStamp,
  isSkippedDay,
  type ImportOriginSeries,
} from './import-origin'

const NEW_YORK = 'America/New_York'

function series(values: Partial<ImportOriginSeries> = {}): ImportOriginSeries {
  return {
    importFrom: [{ key: 'weekly01' }],
    importSkips: null,
    timeZone: NEW_YORK,
    startMinutes: 9 * 60,
    startsAt: null,
    importOffsetMin: 0,
    ...values,
  }
}

describe('importKey', () => {
  it.each([
    ['weekly01', 'weekly01'],
    ['weekly01_R20270201', 'weekly01'],
    ['weekly01_R20270201T033000', 'weekly01'],
    ['weekly01_R20270201T033000Z_R20270301', 'weekly01'],
    ['weekly01_20270201T033000Z', 'weekly01_20270201T033000Z'],
  ])('reads %s as %s', (id, key) => {
    expect(importKey(id)).toBe(key)
  })
})

describe('googleDay', () => {
  it('is the local day in the zone, UTC with none', () => {
    const at = new Date('2027-01-05T03:30:00Z')
    expect(googleDay(at, NEW_YORK)).toBe('2027-01-04')
    expect(googleDay(at, null)).toBe('2027-01-05')
  })
})

describe('importStamp', () => {
  const at = new Date('2027-01-05T14:00:00Z')

  it('marks nothing for a series of no import, and gives no day where no Google series is known', () => {
    expect(importStamp(series({ importFrom: null }), at)).toEqual({
      importKeys: null,
      importDay: null,
    })
    expect(importStamp(series({ importFrom: [] }), at)).toEqual({ importKeys: [], importDay: null })
    expect(importStamp(series({ importFrom: [{ key: null }] }), at)).toEqual({
      importKeys: [],
      importDay: null,
    })
  })

  it('takes a move over midnight off the day', () => {
    expect(importStamp(series(), at).importDay).toBe('2027-01-05')
    expect(importStamp(series({ importOffsetMin: 60 }), at).importDay).toBe('2027-01-05')
    expect(importStamp(series({ importOffsetMin: 600 }), at).importDay).toBe('2027-01-04')
    expect(importStamp(series({ importOffsetMin: 24 * 60 }), at).importDay).toBe('2027-01-04')
    expect(importStamp(series({ importOffsetMin: -16 * 60 }), at).importDay).toBe('2027-01-06')
  })

  it('reads the move from the first start once the rule has another time', () => {
    // Google's 22:00, moved to 01:00 the day after, then given 03:00.
    const moved = series({
      startMinutes: 180,
      importOffsetMin: 180,
      startsAt: new Date('2027-01-05T06:00:00Z'),
    })
    expect(importStamp(moved, new Date('2027-01-12T08:00:00Z')).importDay).toBe('2027-01-11')
    // A first start at the rule's own time says the same as the rule.
    const kept = series({ importOffsetMin: 600, startsAt: at })
    expect(importStamp(kept, at).importDay).toBe('2027-01-04')
  })
})

describe('isSkippedDay', () => {
  const at = new Date('2027-01-05T14:00:00Z')

  it('says whether the person deleted the day', () => {
    const skips = [importSkip('2027-01-05', 'weekly01')]
    expect(skips).toEqual(['2027-01-05 weekly01'])
    expect(isSkippedDay(series({ importSkips: skips }), at)).toBe(true)
    expect(isSkippedDay(series({ importSkips: ['2027-01-05 other01'] }), at)).toBe(false)
    expect(isSkippedDay(series({ importSkips: ['2027-01-04 weekly01'] }), at)).toBe(false)
    expect(isSkippedDay(series(), at)).toBe(false)
    expect(isSkippedDay(series({ importFrom: [], importSkips: skips }), at)).toBe(false)
    expect(isSkippedDay(series({ importFrom: null, importSkips: skips }), at)).toBe(false)
  })
})

describe('changedZoneSkips', () => {
  const skips = ['2027-01-05 weekly01']

  it('keeps the list in the same zone', () => {
    expect(changedZoneSkips(series({ importSkips: skips }), NEW_YORK)).toEqual(skips)
    expect(changedZoneSkips(series({ timeZone: null, importSkips: skips }), 'UTC')).toEqual(skips)
    expect(changedZoneSkips(series(), 'UTC')).toBeNull()
  })

  it('keeps a day only where the new zone reads the same one', () => {
    const late = { importSkips: skips, startMinutes: 23 * 60 }
    expect(changedZoneSkips(series({ importSkips: skips }), 'Europe/Berlin')).toEqual(skips)
    expect(changedZoneSkips(series(late), 'Europe/Berlin')).toEqual([])
    // Read at Google's own time, whatever a move in Cybond made of it.
    const moved = series({ ...late, startMinutes: 60, importOffsetMin: 120 })
    expect(changedZoneSkips(moved, 'Europe/Berlin')).toEqual([])
  })

  it('reads the day at Google’s time, not at one the person gave the series since', () => {
    const startsAt = new Date('2027-01-05T04:00:00Z')
    const edited = series({ importSkips: skips, startMinutes: 9 * 60, startsAt })
    expect(changedZoneSkips(edited, 'Europe/Berlin')).toEqual([])
    const early = new Date('2027-01-05T14:00:00Z')
    const late = series({ importSkips: skips, startMinutes: 23 * 60, startsAt: early })
    expect(changedZoneSkips(late, 'Europe/Berlin')).toEqual(skips)
  })
})
