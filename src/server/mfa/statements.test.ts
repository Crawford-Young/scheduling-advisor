// @vitest-environment node
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// What the statements do is held by tests/integration/mfa*.pg.test.ts; here
// only which mark each one sets, and when it counts as set.
const { execute } = vi.hoisted(() => ({ execute: vi.fn() }))
vi.mock('@/db', () => ({ db: { execute } }))

import { passEmail, passSession } from '@/server/mfa/statements'

const ACCEPTING = sql`(select 'u1' as user_id)`

beforeEach(() => execute.mockReset().mockResolvedValue({ rowCount: 1 }))

describe.each([
  ['passSession', passSession, 'mfa_passed_at'],
  ['passEmail', passEmail, 'email_passed_at'],
])('%s', (_name, pass, column) => {
  it('sets its own mark on that one session', async () => {
    await expect(pass(ACCEPTING, 's1')).resolves.toBe(true)
    const { sql: text, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0])
    expect(text).toContain(`set "${column}" = now()`)
    expect(params).toEqual(['s1'])
  })

  it('is false when nothing was accepted', async () => {
    execute.mockResolvedValue({ rowCount: 0 })
    await expect(pass(ACCEPTING, 's1')).resolves.toBe(false)
  })
})
