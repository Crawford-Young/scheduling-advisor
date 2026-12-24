import { afterEach, describe, expect, it } from 'vitest'
import { friendlyDay } from './friendly-day'

const HOST_ZONE = process.env['TZ']

afterEach(() => {
  if (HOST_ZONE === undefined) delete process.env['TZ']
  else process.env['TZ'] = HOST_ZONE
})

describe('friendlyDay', () => {
  it('names the weekday, month and day of a date in this year', () => {
    expect(friendlyDay('2026-12-28', new Date(2026, 11, 24))).toBe('Mon, Dec 28')
  })

  it('adds the year when it is not this one', () => {
    expect(friendlyDay('2027-01-04', new Date(2026, 11, 24))).toBe('Mon, Jan 4, 2027')
    expect(friendlyDay('2025-12-29', new Date(2026, 0, 1))).toBe('Mon, Dec 29, 2025')
  })

  it.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago'])(
    'never moves the day, and reads this year where the person is: %s',
    (zone) => {
      process.env['TZ'] = zone
      expect(friendlyDay('2026-12-31', new Date(2026, 11, 31, 23))).toBe('Thu, Dec 31')
      expect(friendlyDay('2027-01-01', new Date(2027, 0, 1, 1))).toBe('Fri, Jan 1')
    },
  )
})
