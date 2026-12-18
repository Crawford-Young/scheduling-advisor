import { describe, expect, it } from 'vitest'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { NeonDbError } from '@neondatabase/serverless'
import { isUniqueViolation, sqlStateOf, unwrapQueryError } from '@/lib/db-errors'

describe('isUniqueViolation', () => {
  it('matches the real DrizzleQueryError(NeonDbError) the UPDATE path throws', () => {
    const driverError = new NeonDbError('duplicate key value violates unique constraint')
    driverError.code = '23505'
    const thrown = new DrizzleQueryError('update "users" set "username" = $1', [], driverError)
    expect(isUniqueViolation(thrown)).toBe(true)
  })

  it('matches a bare driver error carrying the SQLSTATE', () => {
    expect(isUniqueViolation({ code: '23505' })).toBe(true)
  })

  it('does not match a different SQLSTATE on the cause', () => {
    expect(isUniqueViolation({ cause: { code: '23503' } })).toBe(false)
  })

  it('does not match an error with no cause', () => {
    expect(isUniqueViolation(new Error('connection lost'))).toBe(false)
  })

  it('does not match when the cause is null', () => {
    expect(isUniqueViolation({ cause: null })).toBe(false)
  })

  it('does not match a numeric code', () => {
    expect(isUniqueViolation({ code: 23505 })).toBe(false)
  })

  it('does not match a non-object error', () => {
    expect(isUniqueViolation('23505')).toBe(false)
  })

  it('does not match null', () => {
    expect(isUniqueViolation(null)).toBe(false)
  })
})

describe('unwrapQueryError', () => {
  it("gives the driver error drizzle's DrizzleQueryError carries as its cause", () => {
    const driverError = new NeonDbError('connection lost')
    const thrown = new DrizzleQueryError('select 1', [], driverError)
    expect(unwrapQueryError(thrown)).toBe(driverError)
  })

  it('keeps a DrizzleQueryError that has no cause', () => {
    const thrown = new DrizzleQueryError('select 1', [])
    expect(unwrapQueryError(thrown)).toBe(thrown)
  })

  it('keeps any other error, even one with a cause', () => {
    const other = new Error('outer', { cause: new Error('inner') })
    expect(unwrapQueryError(other)).toBe(other)
    expect(unwrapQueryError('not an error')).toBe('not an error')
  })
})

describe('sqlStateOf', () => {
  it('reads the SQLSTATE a driver error carries', () => {
    const driverError = new NeonDbError('division by zero')
    driverError.code = '22012'
    expect(sqlStateOf(driverError)).toBe('22012')
  })

  it('reads nothing from a numeric code, a codeless error, null or a string', () => {
    expect(sqlStateOf({ code: 22012 })).toBeUndefined()
    expect(sqlStateOf(new Error('connection lost'))).toBeUndefined()
    expect(sqlStateOf(null)).toBeUndefined()
    expect(sqlStateOf('22012')).toBeUndefined()
  })
})
