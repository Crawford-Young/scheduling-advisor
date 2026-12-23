// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { signInCodeEmail } from './sign-in-email-text'

vi.mock('@/env', () => ({ env: {} }))

describe('signInCodeEmail', () => {
  const email = signInCodeEmail('ada@example.com', { id: 'c1', code: '123456' })

  it('goes to the address once per code, with the code out of the subject', () => {
    expect(email).toMatchObject({
      to: 'ada@example.com',
      subject: 'Your Cybond sign-in code',
      idempotencyKey: 'sign-in-code-c1',
    })
  })

  it('says what the code is for, how long it lasts, and what to do with it', () => {
    expect(email.text).toContain('123456')
    expect(email.text).toContain('sign in to Cybond')
    expect(email.text).toContain('10 minutes')
    expect(email.text).toContain('Never share it')
    expect(email.text).toContain('If you did not ask for it, you can ignore this email')
  })
})
