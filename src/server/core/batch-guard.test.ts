import { describe, expect, it } from 'vitest'
import { isGuardRefusal, isStaleBatch } from '@/server/core/batch-guard'

const MARKER = 'something_stale'

function dbError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

const refusal = dbError('22P02', `invalid input syntax for type integer: "${MARKER}"`)

describe('isGuardRefusal', () => {
  it('knows its own marker, wrapped by drizzle or not', () => {
    expect(isGuardRefusal(refusal, MARKER)).toBe(true)
    expect(isGuardRefusal(new Error('Failed query', { cause: refusal }), MARKER)).toBe(true)
  })

  it('leaves another marker, another error and no error alone', () => {
    expect(isGuardRefusal(refusal, 'another_stale')).toBe(false)
    expect(isGuardRefusal(dbError('23505', `"${MARKER}"`), MARKER)).toBe(false)
    expect(isGuardRefusal({ code: '22P02' }, MARKER)).toBe(false)
    expect(isGuardRefusal(null, MARKER)).toBe(false)
  })
})

describe('isStaleBatch', () => {
  it('counts a deadlock too, and nothing else', () => {
    expect(isStaleBatch(refusal, MARKER)).toBe(true)
    expect(isStaleBatch(dbError('40P01', 'deadlock detected'), MARKER)).toBe(true)
    expect(isStaleBatch(dbError('23505', 'duplicate key'), MARKER)).toBe(false)
  })
})
