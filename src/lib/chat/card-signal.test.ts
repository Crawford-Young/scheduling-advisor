import { describe, expect, it } from 'vitest'
import { DENY_SIGNAL, isHiddenSignal, isRecordOnlySignal } from './card-signal'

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

describe('isRecordOnlySignal (cybond-specs#52)', () => {
  it.each([
    '[CONFIRMED] Standup — 2027-01-05 09:00–10:00',
    '[CONFIRMED] Standup — 2027-01-05 09:00–10:00 (recurring)',
    '[CONFIRMED] Logged 5 km for Running on 2027-01-05',
    '[DENY]',
  ])('records %j with no reply', (text) => {
    expect(isRecordOnlySignal(text)).toBe(true)
  })

  it.each([
    '',
    'Plan my week',
    '[DENY] reason: too early',
    '[DENY] ',
    ' [DENY]',
    '[CONFIRM] Delete the standup',
    '[CONFIRMED]',
    'What does [DENY] mean?',
  ])('asks the model about %j', (text) => {
    expect(isRecordOnlySignal(text)).toBe(false)
  })

  it('builds a denial from the one signal word', () => {
    expect(DENY_SIGNAL).toBe('[DENY]')
  })
})
