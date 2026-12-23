import { describe, expect, it } from 'vitest'
import { loginErrorMessage } from './login-error'

describe('loginErrorMessage', () => {
  it('names the two refusals a person can do something about', () => {
    // The account that holds the address may have no Google sign-in at all.
    expect(loginErrorMessage('account_not_linked')).toBe(
      'An account with this email address already exists, and it does not use this Google account. Sign in the way you did before.',
    )
    expect(loginErrorMessage('email_not_verified')).toContain('Verify it with Google')
  })

  it('never repeats a code it does not know', () => {
    expect(loginErrorMessage('<b>Call this number</b>')).toBe(
      "We couldn't sign you in. Please try again.",
    )
  })

  it.each([undefined, '', 'access_denied', ['a', 'b']])('says nothing for %j', (code) => {
    expect(loginErrorMessage(code)).toBeNull()
  })
})
