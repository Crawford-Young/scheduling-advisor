// @vitest-environment node
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const findFirst = vi.hoisted(() => vi.fn())
vi.mock('@/db', () => ({ db: { query: { users: { findFirst } } } }))

import { ownAccountName } from './account-name'

const EMAIL = 'maya@example.test'

beforeEach(() => {
  findFirst.mockReset()
})

describe('ownAccountName', () => {
  it('is the username, as the profile writes it, with the email Google knows', async () => {
    findFirst.mockResolvedValue({ username: 'maya_4821', email: EMAIL })
    expect(await ownAccountName('user-1')).toBe(`@maya_4821 (${EMAIL})`)
  })

  it('is the email of a person with no username yet', async () => {
    findFirst.mockResolvedValue({ username: null, email: EMAIL })
    expect(await ownAccountName('user-1')).toBe(EMAIL)
  })

  it('is null for a person who is gone', async () => {
    findFirst.mockResolvedValue(undefined)
    expect(await ownAccountName('user-1')).toBeNull()
  })

  it('reads those two columns of that one person', async () => {
    findFirst.mockResolvedValue({ username: null, email: EMAIL })
    await ownAccountName('user-1')
    const query = findFirst.mock.lastCall![0] as { readonly columns: unknown; readonly where: SQL }
    expect(query.columns).toEqual({ username: true, email: true })
    expect(new PgDialect().sqlToQuery(query.where)).toMatchObject({
      sql: '"users"."id" = $1',
      params: ['user-1'],
    })
  })
})
