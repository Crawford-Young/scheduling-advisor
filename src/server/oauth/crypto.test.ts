import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ACCESS_TOKEN_PREFIX,
  DCR_CLIENT_ID_PREFIX,
  REFRESH_TOKEN_PREFIX,
  hashSecret,
  isCodeChallenge,
  isCodeVerifier,
  mintAccessToken,
  mintCode,
  mintDcrClientId,
  mintRefreshToken,
  pkceChallengeOf,
  pkceMatches,
  randomToken,
} from './crypto'

// RFC 7636 appendix B: the worked S256 example.
const RFC_APPENDIX_B_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
const RFC_APPENDIX_B_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const BASE64URL_16_BYTES = /^[A-Za-z0-9_-]{22}$/

describe('secrets', () => {
  it('names a DCR client dcr_ + 16 random bytes, never an https URL (that is a CIMD id)', () => {
    const a = mintDcrClientId()
    expect(DCR_CLIENT_ID_PREFIX).toBe('dcr_')
    expect(a.startsWith('dcr_')).toBe(true)
    expect(a.slice(DCR_CLIENT_ID_PREFIX.length)).toMatch(BASE64URL_16_BYTES)
    expect(mintDcrClientId()).not.toBe(a)
  })

  it('mints 32 random bytes as base64url, different every time', () => {
    const a = randomToken()
    const b = randomToken()
    expect(a).toMatch(BASE64URL_32_BYTES)
    expect(b).toMatch(BASE64URL_32_BYTES)
    expect(a).not.toBe(b)
  })

  it('prefixes access and refresh tokens so a leak is recognisable', () => {
    expect(ACCESS_TOKEN_PREFIX).toBe('cyb_at_')
    expect(REFRESH_TOKEN_PREFIX).toBe('cyb_rt_')
    expect(mintAccessToken().slice(0, 7)).toBe('cyb_at_')
    expect(mintAccessToken().slice(7)).toMatch(BASE64URL_32_BYTES)
    expect(mintRefreshToken().slice(0, 7)).toBe('cyb_rt_')
    expect(mintRefreshToken().slice(7)).toMatch(BASE64URL_32_BYTES)
    expect(mintCode()).toMatch(BASE64URL_32_BYTES)
  })

  it('stores a secret only as its SHA-256 hex', () => {
    const token = mintAccessToken()
    expect(hashSecret(token)).toMatch(SHA256_HEX)
    expect(hashSecret(token)).toBe(createHash('sha256').update(token).digest('hex'))
    expect(hashSecret(token)).not.toContain(token.slice(7))
  })
})

describe('PKCE (S256 only)', () => {
  it('computes the RFC 7636 appendix B challenge', () => {
    expect(pkceChallengeOf(RFC_APPENDIX_B_VERIFIER)).toBe(RFC_APPENDIX_B_CHALLENGE)
    expect(pkceMatches(RFC_APPENDIX_B_VERIFIER, RFC_APPENDIX_B_CHALLENGE)).toBe(true)
  })

  it('refuses a wrong verifier, a plain challenge and a malformed challenge', () => {
    expect(pkceMatches(RFC_APPENDIX_B_VERIFIER.replace(/.$/, 'A'), RFC_APPENDIX_B_CHALLENGE)).toBe(
      false,
    )
    // `plain` would send the verifier as the challenge.
    expect(pkceMatches(RFC_APPENDIX_B_VERIFIER, RFC_APPENDIX_B_VERIFIER)).toBe(false)
    expect(pkceMatches(RFC_APPENDIX_B_VERIFIER, 'short')).toBe(false)
    expect(pkceMatches('too-short', RFC_APPENDIX_B_CHALLENGE)).toBe(false)
  })

  it('accepts a verifier of 43 to 128 characters of the RFC 7636 alphabet only', () => {
    expect(isCodeVerifier('a'.repeat(43))).toBe(true)
    expect(isCodeVerifier('A-._~z9'.repeat(18).slice(0, 128))).toBe(true)
    expect(isCodeVerifier('a'.repeat(42))).toBe(false)
    expect(isCodeVerifier('a'.repeat(129))).toBe(false)
    expect(isCodeVerifier(`${'a'.repeat(42)}+`)).toBe(false)
    expect(isCodeVerifier(`${'a'.repeat(42)}=`)).toBe(false)
  })

  it('accepts a challenge only as 43 base64url characters (a SHA-256 digest)', () => {
    expect(isCodeChallenge(RFC_APPENDIX_B_CHALLENGE)).toBe(true)
    expect(isCodeChallenge(`${RFC_APPENDIX_B_CHALLENGE}=`)).toBe(false)
    expect(isCodeChallenge(RFC_APPENDIX_B_CHALLENGE.slice(1))).toBe(false)
    expect(isCodeChallenge(RFC_APPENDIX_B_CHALLENGE.replace('-', '+'))).toBe(false)
  })
})
