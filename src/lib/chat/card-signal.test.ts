import { describe, expect, it } from 'vitest'
import { isHiddenSignal } from './card-signal'

describe('isHiddenSignal', () => {
  it.each([
    '[CONFIRMED] Standup — 2027-01-05 09:00–10:00',
    '[CONFIRMED] Logged 5 km for Running on 2027-01-05',
  ])('hides the confirm signal %s', (text) => {
    expect(isHiddenSignal(text)).toBe(true)
  })

  it.each([
    '',
    'Plan my week',
    '[DENY] reason: too early',
    '[CONFIRM] Delete the standup',
    '[CONFIRMED]',
    'What does [CONFIRMED] mean?',
  ])('keeps %j', (text) => {
    expect(isHiddenSignal(text)).toBe(false)
  })
})
