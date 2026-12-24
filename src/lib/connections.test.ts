import { describe, expect, it } from 'vitest'
import { connectNotice } from './connections'

describe('connectNotice', () => {
  it.each(['cancelled', 'no-access', 'other-account', 'expired', 'failed'])(
    'has words for %s',
    (reason) => {
      expect(connectNotice(reason)).toMatch(/Google/)
    },
  )

  it('names the way on when the connected account needs a reconnect', () => {
    expect(connectNotice('other-needs-reconnect')).toBe(
      'Your calendar connection to another Google account needs reconnecting. Reconnect it or disconnect it first.',
    )
  })

  it('says a connection was not saved', () => {
    expect(connectNotice('not-saved')).toBe("Couldn't save your calendar connection. Try again.")
  })

  it('says to wait while the account is busy', () => {
    expect(connectNotice('busy')).toMatch(/Try again in a minute\.$/)
  })

  it('adds how to remove a refused grant that Google may still have', () => {
    const notice = connectNotice('no-access')!
    expect(connectNotice('no-access', '1')).toBe(
      `${notice} Google may still list Cybond for the account you chose. If that account isn't the one connected here, you can remove it in that Google Account's third-party access.`,
    )
    expect(connectNotice('no-access', 'anything')).toBe(notice)
    expect(connectNotice('made-up', '1')).toBeNull()
  })

  it('blames no delay for a request it cannot match', () => {
    expect(connectNotice('expired')).toMatch(
      /no longer valid, so nothing changed\. If Google Calendar isn't connected, try again\.$/,
    )
  })

  it.each([undefined, '', 'connected', 'toString', '__proto__', ['failed', 'failed']])(
    'says nothing for %j',
    (value) => {
      expect(connectNotice(value)).toBeNull()
    },
  )
})
