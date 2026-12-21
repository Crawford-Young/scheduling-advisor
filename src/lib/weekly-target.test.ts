import { describe, expect, it } from 'vitest'
import { sessionsPerWeek } from '@/lib/weekly-target'

describe('sessionsPerWeek', () => {
  it('is seven for a daily rule, whatever days are listed', () => {
    expect(sessionsPerWeek('daily', [])).toBe(7)
    expect(sessionsPerWeek('daily', [1, 3])).toBe(7)
  })

  it('counts the listed days of a weekly rule', () => {
    expect(sessionsPerWeek('weekly', [1, 3, 5])).toBe(3)
    expect(sessionsPerWeek('weekly', [0])).toBe(1)
  })

  it('is one for a weekly rule on no listed day', () => {
    expect(sessionsPerWeek('weekly', [])).toBe(1)
  })

  it('is one for a monthly or yearly rule and for no rule', () => {
    expect(sessionsPerWeek('monthly', [1, 2, 3])).toBe(1)
    expect(sessionsPerWeek('yearly', [])).toBe(1)
    expect(sessionsPerWeek('none', [1, 2])).toBe(1)
  })
})
