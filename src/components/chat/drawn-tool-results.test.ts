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

describe('rendersToolResult: proposeCheckIn', () => {
  const CARD = {
    eventId: '11111111-1111-4111-8111-111111111111',
    title: 'Strength',
    startAt: '2026-12-26T09:00:00.000Z',
    planVersion: 'v1',
    routeId: 'main',
    results: [{ itemId: 'jog', status: 'skipped' }],
    lines: [{ name: 'Jog', planned: '20 min' }],
  }

  it('draws a check-in proposal', () => {
    expect(rendersToolResult('proposeCheckIn', CARD)).toBe(true)
  })

  it('draws nothing for a refusal, a missing result or one it cannot read', () => {
    for (const result of [{ error: 'Already checked in.' }, undefined, { ...CARD, lines: [] }]) {
      expect(rendersToolResult('proposeCheckIn', result)).toBe(false)
    }
  })
})

describe('rendersToolResult: proposePlanChange', () => {
  const CARD = {
    eventId: '11111111-1111-4111-8111-111111111111',
    title: 'Strength',
    startAt: '2026-12-26T09:00:00.000Z',
    planVersion: 'v1',
    afterVersion: 'v2',
    change: { changes: [{ item: 'i1', action: 'drop' }] },
    newIds: [],
    lines: [{ action: 'drop', name: 'Jog', before: 'Jog: 20 min' }],
  }

  it('draws a plan change', () => {
    expect(rendersToolResult('proposePlanChange', CARD)).toBe(true)
  })

  it('draws nothing for a refusal, a missing result or one it cannot read', () => {
    for (const result of [{ error: 'Harder than planned.' }, undefined, { ...CARD, lines: [] }]) {
      expect(rendersToolResult('proposePlanChange', result)).toBe(false)
    }
  })
})
