// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/env', () => ({ env: {} }))
vi.mock('@/lib/logger', () => ({ logger: {} }))

import { cancelledEmail, codeEmail, finishedEmail, resetPush, warningEmail } from './reset-emails'

const TO = 'ada@example.com'
const READY = new Date('2026-12-26T18:30:00Z')
const LINK = 'https://cybond.example/login/cancel-reset#secret'

describe('the code', () => {
  it.each([
    ['reset-start', 'start resetting'],
    ['reset-finish', 'finish resetting'],
    ['set-up', 'set up a new second step'],
  ] as const)('says what it is for: %s', (purpose, words) => {
    const email = codeEmail(TO, purpose, { id: 'c1', code: '012345' })
    expect(email).toMatchObject({ to: TO, idempotencyKey: 'code-c1' })
    expect(email.text).toContain(words)
    expect(email.text).toContain('\n\n012345\n\n')
    expect(email.text).toContain('for 10 minutes')
    expect(email.subject).not.toContain('012345')
  })
})

describe('the warning', () => {
  it('gives the time in their own zone, and the way to stop it', () => {
    const { text } = warningEmail({ email: TO, timeZone: 'America/New_York' }, 'r1', READY, LINK)
    expect(text).toContain('in 72 hours, on Saturday, December 26')
    expect(text).toContain('1:30')
    expect(text).toContain('EST')
    expect(text).toContain('within 7 days')
    expect(text).toContain(`cancel it now:\n${LINK}`)
  })

  it('never names a minute before it is ready', () => {
    const inside = new Date(READY.getTime() + 1)
    const { text } = warningEmail({ email: TO, timeZone: 'UTC' }, 'r1', inside, LINK)
    expect(text).toContain('6:31')
  })

  it('still goes out when the zone is unknown', () => {
    const { text } = warningEmail({ email: TO, timeZone: 'Mars/Olympus' }, 'r1', READY, LINK)
    expect(text).toContain('UTC')
  })

  it('goes to phones too', () => {
    const reset = { id: 'r1', readyAt: READY, lapsesAt: READY, deviceCancelAllowed: true }
    expect(resetPush(reset, 'UTC')).toEqual({
      title: 'Your second step is being reset',
      body: expect.stringMatching(/Open Cybond and cancel before .*December 26/),
      url: '/settings/security',
    })
    expect(resetPush({ ...reset, deviceCancelAllowed: false }, 'UTC').body).toContain(
      'Cancel with the link we emailed you, or by signing in again, before',
    )
  })
})

describe('what to do when it was not you', () => {
  // They may sign in with Google or with a code sent to this inbox.
  it.each([
    ['the code', codeEmail(TO, 'reset-start', { id: 'c1', code: '012345' })],
    ['the warning', warningEmail({ email: TO, timeZone: 'UTC' }, 'r1', READY, LINK)],
  ])('%s names both ways of signing in', (_which, { text }) => {
    expect(text).toMatch(
      /change the password of the Google account or email inbox you sign in with\./i,
    )
  })
})

describe('what became of it', () => {
  it('names who cancelled it', () => {
    expect(cancelledEmail(TO, 'r1', { device: 'Chrome on Windows' }).text).toContain(
      'from a signed-in device: Chrome on Windows.',
    )
    expect(
      cancelledEmail(TO, 'r1', { device: 'Safari on iPhone', signingIn: true }).text,
    ).toContain('by someone signing in with your second step: Safari on iPhone.')
    expect(cancelledEmail(TO, 'r1', { device: null }).text).toContain('from a signed-in device.')
    expect(cancelledEmail(TO, 'r1', 'link').text).toContain('with the link we emailed you.')
  })

  it('says a finished one signed everything out', () => {
    expect(finishedEmail(TO, 'r1')).toMatchObject({
      to: TO,
      idempotencyKey: 'reset-finished-r1',
      text: expect.stringContaining('Every device was signed out'),
    })
  })
})
