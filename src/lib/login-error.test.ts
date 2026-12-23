import { describe, expect, it } from 'vitest'
import { googleLinkErrorMessage, loginErrorMessage } from './login-error'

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

describe('googleLinkErrorMessage', () => {
  it.each([
    ['account_already_linked_to_different_user', /already signs in to another Cybond account/],
    ['google_already_linked', /Unlink it before you link another/],
    ['unable_to_link_account', /^Google was not linked\. Your sign-in here may have changed/],
    ['email_not_verified', /^Google has not verified the email address of that account yet/],
    ['anything_else', /^Google was not linked\. Try again\.$/],
  ])('says what %s means', (code, says) => {
    expect(googleLinkErrorMessage(code)).toMatch(says)
  })

  it.each([undefined, '', 'access_denied', ['a', 'b']])('says nothing for %j', (code) => {
    expect(googleLinkErrorMessage(code)).toBeNull()
  })
})
