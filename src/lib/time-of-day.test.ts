import { describe, expect, it } from 'vitest'
import { windDownMinutes, windDownTime } from '@/lib/time-of-day'

describe('wind-down at midnight', () => {
  it('reads 00:00 as the end of the day and other times as they are', () => {
    expect(windDownMinutes('00:00')).toBe(1440)
    expect(windDownMinutes('01:00')).toBe(60)
    expect(windDownMinutes('23:00')).toBe(1380)
  })

  it('writes the end of the day as 00:00 and other times as they are', () => {
    expect(windDownTime(1440)).toBe('00:00')
    expect(windDownTime(1380)).toBe('23:00')
  })
})
