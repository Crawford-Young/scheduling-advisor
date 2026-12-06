import { describe, it, expect } from 'vitest'
import {
  REMIND_AT_START,
  REMIND_MINUTES_OPTIONS,
  remindMinutesBeforeSchema,
  reminderShape,
} from '@/lib/schemas/reminders'
import { z } from 'zod'

describe('remindMinutesBeforeSchema', () => {
  it('offers at start, 10, 30 and 60 minutes before, in that order', () => {
    expect(REMIND_MINUTES_OPTIONS).toEqual([0, 10, 30, 60])
    expect(REMIND_AT_START).toBe(0)
  })

  it.each([0, 10, 30, 60, null])('accepts %s', (value) => {
    expect(remindMinutesBeforeSchema.safeParse(value).success).toBe(true)
  })

  it.each([5, 15, 45, 61, -10, 10.5, '10', undefined])('rejects %s', (value) => {
    expect(remindMinutesBeforeSchema.safeParse(value).success).toBe(false)
  })
})

describe('reminderShape', () => {
  const schema = z.object(reminderShape)

  it('makes the field optional', () => {
    expect(schema.parse({})).toEqual({})
  })

  it('passes null through as "no reminder"', () => {
    expect(schema.parse({ remindMinutesBefore: null })).toEqual({ remindMinutesBefore: null })
  })

  it('rejects a lead time that is not offered', () => {
    expect(schema.safeParse({ remindMinutesBefore: 20 }).success).toBe(false)
  })
})
