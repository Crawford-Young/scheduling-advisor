// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { authenticatorLink, codeAt, matchingStep, newSecret, STEP_MS } from '@/server/mfa/totp'

/** RFC 6238's own SHA-1 test secret, "12345678901234567890", in base32. */
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'

describe('codeAt', () => {
  // RFC 6238 appendix B, its 8-digit codes cut to the last 6.
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ])('matches the standard at %i seconds', (seconds, code) => {
    expect(codeAt(RFC_SECRET, Math.floor((seconds * 1000) / STEP_MS))).toBe(code)
  })
})

describe('matchingStep', () => {
  const now = new Date(1_800_000_015_000)
  const step = Math.floor(now.getTime() / STEP_MS)

  it('takes the code of this half minute, and of the one on each side', () => {
    for (const at of [step - 1, step, step + 1]) {
      expect(matchingStep(RFC_SECRET, codeAt(RFC_SECRET, at), now)).toBe(at)
    }
  })

  it('takes no older or later code', () => {
    for (const at of [step - 2, step + 2]) {
      expect(matchingStep(RFC_SECRET, codeAt(RFC_SECRET, at), now)).toBeNull()
    }
  })

  it('takes the spaces people type, and nothing that is not six digits', () => {
    const code = codeAt(RFC_SECRET, step)
    expect(matchingStep(RFC_SECRET, ` ${code.slice(0, 3)} ${code.slice(3)} `, now)).toBe(step)
    for (const wrong of ['', '12345', `${code}0`, 'abcdef', '１２３４５６']) {
      expect(matchingStep(RFC_SECRET, wrong, now)).toBeNull()
    }
  })
})

describe('a new secret', () => {
  it('is 160 random bits in base32', () => {
    expect(newSecret()).toMatch(/^[A-Z2-7]{32}$/)
    expect(newSecret()).not.toBe(newSecret())
  })

  it('goes to the app under the person’s address', () => {
    const link = new URL(authenticatorLink(RFC_SECRET, 'ada+x@example.test'))
    expect(link.protocol).toBe('otpauth:')
    expect(link.href).toContain('totp/Cybond:ada%2Bx%40example.test?')
    expect(Object.fromEntries(link.searchParams)).toEqual({ secret: RFC_SECRET, issuer: 'Cybond' })
  })
})
