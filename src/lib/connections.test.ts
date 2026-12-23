import { describe, expect, it } from 'vitest'
import { connectNotice, outlookConnectValue, type OutlookConnectRefusal } from './connections'

describe('connectNotice', () => {
  it.each(['cancelled', 'no-access', 'other-account', 'expired', 'failed'])(
    'has words for %s',
    (reason) => {
      expect(connectNotice(reason)).toMatch(/Google/)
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
    const notice = connectNotice(outlookConnectValue(reason))
    expect(notice).toMatch(words)
    expect(notice).not.toMatch(/Google/)
  })

  it('blames no delay for a request it cannot match', () => {
    expect(connectNotice('expired')).toMatch(/no longer valid, so nothing changed/)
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
    expect(connectNotice(value)).toBeNull()
  })
})
