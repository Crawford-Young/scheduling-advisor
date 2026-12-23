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

  it('blames no delay for a request it cannot match', () => {
    expect(connectNotice('expired')).toMatch(/no longer valid, so nothing changed/)
  })

  it.each([undefined, '', 'connected', 'toString', '__proto__', ['failed', 'failed']])(
    'says nothing for %j',
    (value) => {
      expect(connectNotice(value)).toBeNull()
    },
  )
})
