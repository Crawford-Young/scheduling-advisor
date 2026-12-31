import { describe, expect, it } from 'vitest'
import { seriesZoneNote } from './series-zone-note'

const WINTER = new Date('2026-12-07T12:00:00Z')
const SUMMER = new Date('2026-07-07T12:00:00Z')

describe('seriesZoneNote', () => {
  it("is silent for the viewer's own zone", () => {
    expect(seriesZoneNote('Europe/Paris', 'Europe/Paris', WINTER)).toBeNull()
  })

  it('is silent for another zone that shows the same clock', () => {
    expect(seriesZoneNote('Europe/Paris', 'Europe/Berlin', WINTER)).toBeNull()
  })

  it('names the zone by its city', () => {
    expect(seriesZoneNote('America/Los_Angeles', 'Europe/Paris', WINTER)).toBe('Los Angeles time')
    expect(seriesZoneNote('America/Argentina/Buenos_Aires', 'UTC', WINTER)).toBe(
      'Buenos Aires time',
    )
  })

  it('reads a series with no zone as UTC', () => {
    expect(seriesZoneNote(null, 'America/New_York', WINTER)).toBe('UTC time')
    expect(seriesZoneNote(null, 'UTC', WINTER)).toBeNull()
  })

  it('follows daylight saving: Phoenix is on Denver time in winter only', () => {
    expect(seriesZoneNote('America/Phoenix', 'America/Denver', WINTER)).toBeNull()
    expect(seriesZoneNote('America/Phoenix', 'America/Denver', SUMMER)).toBe('Phoenix time')
  })

  it('tells apart zones on the same hour of different days', () => {
    expect(seriesZoneNote('Pacific/Kiritimati', 'Pacific/Honolulu', WINTER)).toBe('Kiritimati time')
  })

  it('is silent when either zone is unreadable', () => {
    expect(seriesZoneNote('Mars/Base', 'UTC', WINTER)).toBeNull()
    expect(seriesZoneNote('UTC', 'Mars/Base', WINTER)).toBeNull()
  })
})
