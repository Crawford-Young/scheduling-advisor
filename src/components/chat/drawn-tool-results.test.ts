import { describe, expect, it } from 'vitest'
import { rendersToolResult } from './drawn-tool-results'

const HABIT = {
  title: 'Evening reading',
  date: '2026-01-05',
  weeklyTarget: 1,
  sessions: [{ day: 'Mon', date: '2026-01-05', start: '21:00', end: '21:20', minutes: 20 }],
}

describe('rendersToolResult: proposeHabit', () => {
  it('draws a habit proposal', () => {
    expect(rendersToolResult('proposeHabit', HABIT)).toBe(true)
  })

  it('draws nothing for a refusal, a missing result or one it cannot read', () => {
    for (const result of [{ error: 'Two sessions on Mon.' }, undefined, { title: 'Reading' }]) {
      expect(rendersToolResult('proposeHabit', result)).toBe(false)
    }
  })
})
