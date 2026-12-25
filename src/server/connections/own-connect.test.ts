import { describe, expect, it } from 'vitest'
import { GOOGLE_OWN_CONNECT } from './own-connect'

// Which consent a calendar connect uses in a deployed build. `false` is the way
// back to connecting through the sign-in (docs/agents/auth-and-google.md).
describe('GOOGLE_OWN_CONNECT', () => {
  it('is on: a connect uses Cybond’s own consent', () => {
    expect(GOOGLE_OWN_CONNECT).toBe(true)
  })
})
