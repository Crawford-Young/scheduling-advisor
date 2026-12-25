import { describe, expect, it } from 'vitest'
import { connectNotice, outlookConnectValue, type OutlookConnectRefusal } from './connections'

const OFFERED = { outlookOffered: true }
const NOT_OFFERED = { outlookOffered: false }

describe('connectNotice', () => {
  it.each(['cancelled', 'no-access', 'other-account', 'expired', 'failed'])(
    'has words for %s',
    (reason) => {
      expect(connectNotice(reason, undefined, OFFERED)).toMatch(/Google/)
      expect(connectNotice(reason, undefined, NOT_OFFERED)).toMatch(/Google/)
    },
  )

  it.each<[OutlookConnectRefusal, RegExp]>([
    ['cancelled', /Microsoft/],
    ['admin-approval', /^Your organization has to approve Cybond first/],
    ['no-access', /Microsoft/],
    ['other-account', /Outlook/],
    ['expired', /Microsoft/],
    ['failed', /Outlook/],
  ])('has Outlook words, never Google’s, for %s', (reason, words) => {
    const notice = connectNotice(outlookConnectValue(reason), undefined, OFFERED)
    expect(notice).toMatch(words)
    expect(notice).not.toMatch(/Google/)
    // A made-up link names nothing the person cannot connect.
    expect(connectNotice(outlookConnectValue(reason), undefined, NOT_OFFERED)).toBeNull()
    // What is left at Google says nothing of Microsoft.
    expect(connectNotice(outlookConnectValue(reason), '1', OFFERED)).toBe(notice)
  })

  it('names the way on when the connected account needs a reconnect', () => {
    expect(connectNotice('other-needs-reconnect', undefined, NOT_OFFERED)).toBe(
      'Your calendar connection to another Google account needs reconnecting. Reconnect it or disconnect it first.',
    )
  })

  it('says a connection was not saved', () => {
    expect(connectNotice('not-saved', undefined, NOT_OFFERED)).toBe(
      "Couldn't save your calendar connection. Try again.",
    )
  })

  it('says to wait while the account is busy', () => {
    expect(connectNotice('busy', undefined, NOT_OFFERED)).toMatch(/Try again in a minute\.$/)
  })

  it('adds how to remove a refused grant that Google may still have', () => {
    const notice = connectNotice('no-access', undefined, NOT_OFFERED)!
    expect(connectNotice('no-access', '1', NOT_OFFERED)).toBe(
      `${notice} Google may still list Cybond for the account you chose. If that account isn't the one connected here, you can remove it in that Google Account's third-party access.`,
    )
    expect(connectNotice('no-access', 'anything', NOT_OFFERED)).toBe(notice)
    expect(connectNotice('made-up', '1', NOT_OFFERED)).toBeNull()
  })

  it('blames no delay for a request it cannot match', () => {
    expect(connectNotice('expired', undefined, NOT_OFFERED)).toMatch(
      /no longer valid, so nothing changed\. If you still need to, try again\.$/,
    )
  })

  it.each([
    undefined,
    '',
    'connected',
    'admin-approval',
    'outlook-',
    'outlook-nope',
    'toString',
    '__proto__',
    ['failed', 'failed'],
  ])('says nothing for %j', (value) => {
    expect(connectNotice(value, undefined, OFFERED)).toBeNull()
  })
})
