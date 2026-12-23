// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

// Whether someone has a second step is asked of Postgres in
// tests/integration/mfa.pg.test.ts; here only the clock and the short cut.
const { execute } = vi.hoisted(() => ({ execute: vi.fn() }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: Object.assign(drizzle(vi.fn()), { execute }) }
})

import { FRESH_MS, isFresh, isPending } from '@/server/mfa/state'

const NOW = new Date('2026-12-23T12:00:00Z')
const session = { id: 's', user: { id: 'u' }, startedAt: NOW } as never as Parameters<
  typeof isPending
>[0]

describe('isFresh', () => {
  it('counts for fifteen minutes', () => {
    expect(isFresh(NOW, NOW)).toBe(true)
    expect(isFresh(new Date(NOW.getTime() - FRESH_MS + 1), NOW)).toBe(true)
    expect(isFresh(new Date(NOW.getTime() - FRESH_MS), NOW)).toBe(false)
    expect(isFresh(null, NOW)).toBe(false)
  })
})

describe('isPending', () => {
  it('asks nothing about a session that passed', async () => {
    expect(await isPending({ ...session, mfaPassedAt: NOW })).toBe(false)
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([true, false])('is whether there is a second step to pass: %s', async (on) => {
    execute.mockResolvedValueOnce({ rows: [{ on }] })
    expect(await isPending({ ...session, mfaPassedAt: null })).toBe(on)
  })
})
