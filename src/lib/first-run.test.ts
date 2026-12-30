import { describe, expect, it } from 'vitest'
import {
  FIRST_RUN_STEP_COUNT,
  HABIT_SUGGESTIONS,
  isAwakeWindowValid,
  needsFirstRun,
  windDownMinutes,
  windDownTime,
} from './first-run'
import { minutesToTimeString, timeStringToMinutes } from './time-of-day'

// cybond-specs#16: the first run replaces the EMPTY calendar of a user who has
// neither finished nor skipped it. A user with any event is a returning user
// and never sees it, so it can never block them.
describe('needsFirstRun', () => {
  it('is true for a user with no marker and no events', () => {
    expect(needsFirstRun({ firstRunDoneAt: null, hasEvents: false })).toBe(true)
  })

  it('is false once the first run was finished or skipped', () => {
    expect(needsFirstRun({ firstRunDoneAt: new Date('2026-12-06'), hasEvents: false })).toBe(false)
  })

  it('is false for a user who already has events (a returning user)', () => {
    expect(needsFirstRun({ firstRunDoneAt: null, hasEvents: true })).toBe(false)
  })
})

describe('first run constants', () => {
  it('has three steps', () => {
    expect(FIRST_RUN_STEP_COUNT).toBe(3)
  })

  it('offers a few distinct habit suggestions', () => {
    expect(HABIT_SUGGESTIONS.length).toBeGreaterThanOrEqual(3)
    expect(new Set(HABIT_SUGGESTIONS).size).toBe(HABIT_SUGGESTIONS.length)
  })
})

describe('time of day conversion', () => {
  it.each([
    [0, '00:00'],
    [420, '07:00'],
    [545, '09:05'],
    [1380, '23:00'],
    [1439, '23:59'],
  ])('%i minutes reads as %s and back', (minutes, text) => {
    expect(minutesToTimeString(minutes)).toBe(text)
    expect(timeStringToMinutes(text)).toBe(minutes)
  })

  it('reads a malformed value as midnight rather than NaN', () => {
    expect(timeStringToMinutes('')).toBe(0)
  })
})

describe('isAwakeWindowValid', () => {
  it('accepts a wind-down time after the wake-up time', () => {
    expect(isAwakeWindowValid(420, 1380)).toBe(true)
  })

  it('refuses a wind-down time at or before the wake-up time', () => {
    expect(isAwakeWindowValid(420, 420)).toBe(false)
    expect(isAwakeWindowValid(1380, 60)).toBe(false)
  })
})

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
