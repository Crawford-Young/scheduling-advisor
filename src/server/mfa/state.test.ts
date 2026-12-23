// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

// Whether someone has a second step is asked of Postgres in
// tests/integration/mfa.pg.test.ts; here only the clock and the short cut.
const { execute } = vi.hoisted(() => ({ execute: vi.fn() }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: Object.assign(drizzle(vi.fn()), { execute }) }
})

import { FRESH_MS, hasSecondStep, isFresh, stepOwed } from '@/server/mfa/state'

const NOW = new Date('2026-12-23T12:00:00Z')
const session = { id: 's', user: { id: 'u' }, startedAt: NOW } as never as Parameters<
  typeof stepOwed
>[0]

describe('isFresh', () => {
  it('counts for fifteen minutes', () => {
    expect(isFresh(NOW, NOW)).toBe(true)
    expect(isFresh(new Date(NOW.getTime() - FRESH_MS + 1), NOW)).toBe(true)
    expect(isFresh(new Date(NOW.getTime() - FRESH_MS), NOW)).toBe(false)
    expect(isFresh(null, NOW)).toBe(false)
  })
})

describe('hasSecondStep', () => {
  it.each([true, false])('answers what the database says: %s', async (on) => {
    execute.mockResolvedValueOnce({ rows: [{ on }] })
    expect(await hasSecondStep('u')).toBe(on)
  })
})

describe('stepOwed', () => {
  it('asks nothing about a session that passed', async () => {
    expect(await stepOwed({ ...session, mfaPassedAt: NOW })).toBe('nothing')
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ['pass', { on: true, must: false }],
    ['pass', { on: true, must: true }],
    ['set-up', { on: false, must: true }],
    ['nothing', { on: false, must: false }],
  ])('is %s for %o', async (owed, row) => {
    execute.mockResolvedValueOnce({ rows: [row] })
    expect(await stepOwed({ ...session, mfaPassedAt: null })).toBe(owed)
  })

  it('lets nobody through whose account is gone', async () => {
    execute.mockResolvedValueOnce({ rows: [] })
    expect(await stepOwed({ ...session, mfaPassedAt: null })).toBe('pass')
  })
})
