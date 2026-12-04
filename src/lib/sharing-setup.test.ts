import { describe, expect, it } from 'vitest'
import { needsSharingSetup } from './sharing-setup'

describe('needsSharingSetup', () => {
  it('is true with no prefs row (a user who never saved Settings)', () => {
    expect(needsSharingSetup(null)).toBe(true)
    expect(needsSharingSetup(undefined)).toBe(true)
  })

  it('is true while the answer was never recorded', () => {
    expect(needsSharingSetup({ sharingSetupAt: null })).toBe(true)
  })

  it('is false once answered, so the step never shows twice', () => {
    expect(needsSharingSetup({ sharingSetupAt: new Date('2026-12-03T10:00:00Z') })).toBe(false)
  })
})
