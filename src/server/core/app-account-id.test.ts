import { describe, expect, it } from 'vitest'
import { appAccountId } from '@/server/core/app-account-id'

const ONE = '69a00000-0000-4000-8000-00000000069a'
const TWO = '69b00000-0000-4000-8000-00000000069b'

describe('appAccountId', () => {
  it('is the same for one person every time, and another for another person', () => {
    expect(appAccountId(ONE)).toBe(appAccountId(ONE))
    expect(appAccountId(ONE)).not.toBe(appAccountId(TWO))
  })

  it('never changes from one release to the next', () => {
    // sha256sum of `cybond-app-account:v1:` and the id, worked out apart from the code.
    expect(appAccountId(ONE)).toBe(
      '00481911fa91218af45b391f0f4b8410fc25d4f848567de5eac6ebd886b27263',
    )
  })

  it('holds nothing of the id it is made from', () => {
    const id = appAccountId(ONE)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(id).not.toContain(ONE)
    expect(id).not.toContain(ONE.replaceAll('-', ''))
  })
})
