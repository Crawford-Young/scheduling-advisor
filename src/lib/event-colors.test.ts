import { describe, expect, it } from 'vitest'
import { STORED_EVENT_COLORS } from '@/lib/event-colors'
import { EVENT_COLORS } from '@/lib/ui'

// The server's list is written out, because `@/lib/ui` is a client module.
describe('the stored event colours', () => {
  it('are the picker’s own, without its no-colour choice', () => {
    expect([...STORED_EVENT_COLORS]).toEqual(EVENT_COLORS.filter((name) => name !== 'default'))
  })
})
