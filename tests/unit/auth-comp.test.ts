import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

// The comp for listed emails, run from Auth.js callbacks.signIn and
// events.createUser (src/auth.ts). callbacks.signIn runs BEFORE a new user row
// exists, so createUser grants it to a new account, after any signup deal, and
// signIn covers accounts listed later: the comp must not hinge on a zero
// balance, and a database error in it must never abort the sign-in.

const db = vi.hoisted(() => {
  // An Error in the queue makes that select reject.
  const selectResults: (unknown[] | Error)[] = []
  const selectFrom = vi.fn()
  const selectWhere = vi.fn()
  const updateSet = vi.fn()
  const updateWhere = vi.fn()
  const insertInto = vi.fn()
  const insertValues = vi.fn()
  const onConflictDoNothing = vi.fn()
  const select = vi.fn(() => ({
    from: (table: unknown) => {
      selectFrom(table)
      return {
        where: (cond: unknown) => {
          selectWhere(cond)
          return {
            limit: async () => {
              const next = selectResults.shift() ?? []
              if (next instanceof Error) throw next
              return next
            },
          }
        },
      }
    },
  }))
  const update = vi.fn(() => ({
    set: (values: unknown) => {
      updateSet(values)
      return { where: async (cond: unknown) => updateWhere(cond) }
    },
  }))
  const insert = vi.fn((table: unknown) => {
    insertInto(table)
    return {
      values: (values: unknown) => {
        insertValues(values)
        return { onConflictDoNothing: async (config: unknown) => onConflictDoNothing(config) }
      },
    }
  })
  return {
    selectResults,
    selectFrom,
    selectWhere,
    updateSet,
    updateWhere,
    insertInto,
    insertValues,
    onConflictDoNothing,
    client: { select, update, insert },
  }
})

vi.mock('@/db', () => ({ db: db.client }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

import { tokenLedger, users } from '@/db/schema'
import { reportError } from '@/lib/report-error'
import {
  COMP_GRANT_TOKENS,
  compLedgerId,
  grantCompIfListed,
  parseCompedEmails,
} from '@/server/comped-accounts'

const dialect = new PgDialect()
const render = (cond: unknown) => dialect.sqlToQuery(cond as SQL)

const LISTED = parseCompedEmails(' Maya@Example.com , friend@example.com')

beforeEach(() => {
  vi.clearAllMocks()
  db.selectResults.length = 0
})

describe('parseCompedEmails', () => {
  it('reads a comma list, trimmed and lower-cased', () => {
    expect([...LISTED]).toEqual(['maya@example.com', 'friend@example.com'])
  })

  it('is empty when the variable is unset or blank', () => {
    expect(parseCompedEmails(undefined).size).toBe(0)
    expect(parseCompedEmails('').size).toBe(0)
  })
})

describe('compLedgerId', () => {
  it('is a version 5 UUID fixed per user', () => {
    expect(compLedgerId('user-1')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-/)
    expect(compLedgerId('user-1')).toBe(compLedgerId('user-1'))
    expect(compLedgerId('user-2')).not.toBe(compLedgerId('user-1'))
  })
})

describe('grantCompIfListed', () => {
  it('does nothing for an email that is not listed, or no email', async () => {
    await grantCompIfListed('someone@example.com', LISTED)
    await grantCompIfListed(null, LISTED)
    await grantCompIfListed(undefined, LISTED)
    expect(db.client.select).not.toHaveBeenCalled()
  })

  it('does nothing before the account exists (the first sign-in)', async () => {
    db.selectResults.push([])
    await grantCompIfListed('maya@example.com', LISTED)
    expect(db.selectFrom).toHaveBeenCalledWith(users)
    expect(render(db.selectWhere.mock.calls[0]![0]).params).toEqual(['maya@example.com'])
    expect(db.client.update).not.toHaveBeenCalled()
    expect(db.client.insert).not.toHaveBeenCalled()
  })

  it('marks a listed account comped and writes the comp under its fixed id', async () => {
    db.selectResults.push([{ id: 'user-1' }], [])
    await grantCompIfListed('MAYA@example.com', LISTED)

    expect(db.updateSet).toHaveBeenCalledWith({ plan: 'comped' })
    expect(render(db.updateWhere.mock.calls[0]![0]).params).toEqual(['user-1'])
    expect(db.insertInto).toHaveBeenCalledWith(tokenLedger)
    expect(db.insertValues).toHaveBeenCalledWith({
      id: compLedgerId('user-1'),
      userId: 'user-1',
      type: 'monthly_grant',
      amount: COMP_GRANT_TOKENS,
    })
    // Two sign-ins at once both write the same id: the second is a no-op.
    expect(db.onConflictDoNothing).toHaveBeenCalledWith({ target: tokenLedger.id })
  })

  it('decides by an existing monthly_grant row, not the balance', async () => {
    // The account already holds a signup-deal credit (a non-zero balance) and
    // no comp yet: the lookup reads only its monthly_grant rows.
    db.selectResults.push([{ id: 'user-1' }], [])
    await grantCompIfListed('maya@example.com', LISTED)

    expect(db.selectFrom).toHaveBeenLastCalledWith(tokenLedger)
    const lookup = render(db.selectWhere.mock.calls[1]![0])
    expect(lookup.sql).toBe('("token_ledger"."user_id" = $1 and "token_ledger"."type" = $2)')
    expect(lookup.params).toEqual(['user-1', 'monthly_grant'])
    expect(db.insertValues).toHaveBeenCalledTimes(1)
  })

  it('writes no second comp once a monthly_grant row exists', async () => {
    db.selectResults.push([{ id: 'user-1' }], [{ id: 'ledger-1' }])
    await grantCompIfListed('maya@example.com', LISTED)

    expect(db.updateSet).toHaveBeenCalledWith({ plan: 'comped' })
    expect(db.client.insert).not.toHaveBeenCalled()
  })

  const failure = new Error('db down')
  const ACCOUNT = [{ id: 'user-1' }]

  it.each([
    ['the account lookup', () => db.selectResults.push(failure)],
    [
      'the plan update',
      () => {
        db.selectResults.push(ACCOUNT)
        db.updateWhere.mockImplementationOnce(() => {
          throw failure
        })
      },
    ],
    ['the monthly_grant lookup', () => db.selectResults.push(ACCOUNT, failure)],
    [
      'the credit insert',
      () => {
        db.selectResults.push(ACCOUNT, [])
        db.onConflictDoNothing.mockImplementationOnce(() => {
          throw failure
        })
      },
    ],
  ])('reports a database error in %s and resolves, so sign-in goes on', async (_, arrange) => {
    arrange()

    await expect(grantCompIfListed('maya@example.com', LISTED)).resolves.toBeUndefined()

    // The error alone: no email or id added beside it.
    expect(vi.mocked(reportError).mock.calls).toEqual([[failure]])
  })
})
