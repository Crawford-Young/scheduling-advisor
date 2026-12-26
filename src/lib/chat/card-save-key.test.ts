import { describe, expect, it } from 'vitest'
import { cardSaveKey, type CarriedProposal } from '@/lib/chat/pending-proposals'

// The key has to be what the drawn card uses, or a reopened chat misses its save.
describe('cardSaveKey (#1167)', () => {
  const key = (card: object): string => cardSaveKey(card as CarriedProposal)

  it('is the id a create is made under', () => {
    expect(key({ toolCallId: 'call', createId: 'create' })).toBe('create')
    expect(key({ toolCallId: 'call', seriesId: 'series', proposal: {} })).toBe('series')
  })

  it('is the tool call for a card with no such id', () => {
    expect(key({ toolCallId: 'call' })).toBe('call')
    expect(key({ toolCallId: 'call', checkIn: {} })).toBe('call')
  })
})
