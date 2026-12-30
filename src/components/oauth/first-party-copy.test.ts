import { describe, expect, it } from 'vitest'
import { FIRST_PARTY_SCOPES, OAUTH_SCOPES } from '@/server/oauth/config'
import { firstPartyCopyOf } from './first-party-copy'

describe('firstPartyCopyOf', () => {
  it.each(FIRST_PARTY_SCOPES)('has its own words for the client that holds %s', (scope) => {
    const copy = firstPartyCopyOf([scope])
    expect(copy?.heading).toMatch(/Cybond/)
    expect(new Set(FIRST_PARTY_SCOPES.map((own) => firstPartyCopyOf([own])?.intro)).size).toBe(
      FIRST_PARTY_SCOPES.length,
    )
  })

  it('has none for a client with calendar scopes, or with none', () => {
    expect(firstPartyCopyOf(OAUTH_SCOPES)).toBeNull()
    expect(firstPartyCopyOf([])).toBeNull()
  })
})
