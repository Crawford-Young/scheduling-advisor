import { expect, it } from 'vitest'

import {
  FAKE_GOOGLE_PORT,
  FAKE_MICROSOFT_PORT,
  FAKE_PUSH_PORT,
  FAKE_STRIPE_PORT,
  FAKE_UPSTASH_PORT,
  NEON_SHIM_PORT,
} from '../e2e/support/e2e-config'

// The helper servers and a spec's own server run at the same time, so a shared
// port only fails in the spec that listens second.
it('gives every signed-in e2e server its own port', () => {
  const ports = [
    NEON_SHIM_PORT,
    FAKE_UPSTASH_PORT,
    FAKE_GOOGLE_PORT,
    FAKE_STRIPE_PORT,
    FAKE_PUSH_PORT,
    FAKE_MICROSOFT_PORT,
  ]
  expect(new Set(ports).size).toBe(ports.length)
})
