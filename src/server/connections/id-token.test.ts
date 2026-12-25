import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { claimsOf } from './id-token'

const schema = z.object({ sub: z.string() })
const encode = (claims: unknown): string =>
  Buffer.from(JSON.stringify(claims)).toString('base64url')

describe('claimsOf', () => {
  it('reads the claims the schema names', () => {
    expect(claimsOf(`header.${encode({ sub: 'person', extra: 1 })}.signature`, schema)).toEqual({
      sub: 'person',
    })
  })

  it.each([
    ['absent', undefined],
    ['missing a part', `header.${encode({ sub: 'person' })}`],
    ['not JSON', 'header.bm90IGpzb24.signature'],
    ['missing a claim', `header.${encode({ iss: 'someone' })}.signature`],
  ])('is null for a token that is %s', (_case, token) => {
    expect(claimsOf(token, schema)).toBeNull()
  })
})
