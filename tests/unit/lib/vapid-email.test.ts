import { describe, expect, it } from 'vitest'
import { normaliseVapidEmail, vapidEmailSchema } from '@/lib/vapid-email'

describe('normaliseVapidEmail', () => {
  it('leaves a value that is not a string for the schema to refuse', () => {
    expect(normaliseVapidEmail(undefined)).toBeUndefined()
    expect(vapidEmailSchema.safeParse(undefined).success).toBe(false)
  })

  it('strips padding and one leading mailto: of any case', () => {
    expect(normaliseVapidEmail(' MailTo: a@b.test ')).toBe('a@b.test')
  })
})
