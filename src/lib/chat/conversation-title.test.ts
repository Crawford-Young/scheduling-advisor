import { describe, expect, it } from 'vitest'
import { CONVERSATION_TITLE_MAX_LENGTH, conversationTitleFrom } from './conversation-title'

// #237: the chat surface and the chat route title a new conversation by one
// rule, so a chat the client left mid-reply gets the title it would have shown.
describe('conversationTitleFrom', () => {
  it('is the whole question when it fits', () => {
    expect(conversationTitleFrom('Plan my week')).toBe('Plan my week')
  })

  it('is the opening of a longer question, cut at the limit', () => {
    const question = 'a'.repeat(CONVERSATION_TITLE_MAX_LENGTH) + 'b'
    expect(CONVERSATION_TITLE_MAX_LENGTH).toBe(60)
    expect(conversationTitleFrom(question)).toBe('a'.repeat(CONVERSATION_TITLE_MAX_LENGTH))
  })
})
