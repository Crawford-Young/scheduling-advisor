import { describe, expect, it } from 'vitest'
import { changesTime, instantMs } from './event-time-change'

const NOON = '2026-01-05T12:00:00.000Z'
const NOON_IN_PARIS = '2026-01-05T13:00:00+01:00'
const ONE = '2026-01-05T13:00:00.000Z'

const stored = { startAt: new Date(NOON), endAt: new Date(ONE), allDay: false }
const untimed = { startAt: null, endAt: null, allDay: false }

describe('instantMs', () => {
  it('reads a Date and every spelling of its instant as the same number', () => {
    expect(instantMs(new Date(NOON))).toBe(Date.UTC(2026, 0, 5, 12))
    expect(instantMs(NOON)).toBe(instantMs(new Date(NOON)))
    expect(instantMs(NOON_IN_PARIS)).toBe(instantMs(NOON))
  })

  it('keeps null as null', () => {
    expect(instantMs(null)).toBeNull()
  })
})

describe('changesTime', () => {
  it.each([
    ['nothing', {}],
    ['fields that are present but undefined', { startAt: undefined, endAt: undefined }],
    ['the stored time', { startAt: NOON, endAt: ONE, allDay: false }],
    ['the stored start spelled with an offset', { startAt: NOON_IN_PARIS }],
  ])('is false for %s', (_label, sent) => {
    expect(changesTime(sent, stored)).toBe(false)
  })

  it.each([
    ['another start', { startAt: ONE }],
    ['another end', { endAt: NOON }],
    ['another all-day flag', { allDay: true }],
    ['one change among fields resent as stored', { startAt: NOON, endAt: ONE, allDay: true }],
    ['a start taken away', { startAt: null }],
    ['an end taken away', { endAt: null }],
  ])('is true for %s', (_label, sent) => {
    expect(changesTime(sent, stored)).toBe(true)
  })

  it('tells a row with no time from one that gets a time', () => {
    expect(changesTime({ startAt: null, endAt: null }, untimed)).toBe(false)
    expect(changesTime({ startAt: NOON }, untimed)).toBe(true)
    expect(changesTime({ endAt: ONE }, untimed)).toBe(true)
  })

  it('leaves a row that ends when it starts alone when its times are resent', () => {
    const zeroLength = { ...stored, endAt: new Date(NOON) }

    expect(changesTime({ startAt: NOON, endAt: NOON, allDay: false }, zeroLength)).toBe(false)
  })
})
