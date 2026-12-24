import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearComposerDraft,
  declineReason,
  joinTexts,
  saveComposerDraft,
  takeComposerDraft,
} from './composer-draft'
import { confirmedLine, denyLine } from '@/lib/chat/card-signal'
import { MAX_CHAT_MESSAGE_LENGTH } from '@/lib/schemas/chat'

const CONVO = 'c0ffee00-0000-4000-8000-000000000001'
const OTHER_CONVO = 'c0ffee00-0000-4000-8000-000000000002'

// #883: the composer's text, kept across the reload an error row offers, for
// the one conversation it was typed in.
describe('composer draft (#883)', () => {
  afterEach(() => {
    window.sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('gives the saved text back once', () => {
    saveComposerDraft(CONVO, 'And on Friday?')
    expect(takeComposerDraft(CONVO)).toBe('And on Friday?')
    expect(takeComposerDraft(CONVO)).toBeNull()
  })

  it('gives it back only to the conversation it was typed in', () => {
    saveComposerDraft(CONVO, 'And on Friday?')
    expect(takeComposerDraft(OTHER_CONVO)).toBeNull()
    expect(takeComposerDraft(CONVO)).toBe('And on Friday?')
  })

  it('saves nothing for an empty composer', () => {
    saveComposerDraft(CONVO, '  ')
    expect(window.sessionStorage.length).toBe(0)
    expect(takeComposerDraft(CONVO)).toBeNull()
  })

  it('drops the older draft of a composer that is now empty, and only that one', () => {
    saveComposerDraft(CONVO, 'And on Friday?')
    saveComposerDraft(OTHER_CONVO, 'Keep me')
    saveComposerDraft(CONVO, '')
    expect(takeComposerDraft(CONVO)).toBeNull()
    expect(takeComposerDraft(OTHER_CONVO)).toBe('Keep me')
  })

  // A refused text put before a newer one can be longer than one message.
  it('gives back a text too long to send, for the person to cut', () => {
    const long = 'x'.repeat(MAX_CHAT_MESSAGE_LENGTH + 1)
    saveComposerDraft(CONVO, long)
    expect(takeComposerDraft(CONVO)).toBe(long)
  })

  it('drops a stored blank, for good', () => {
    window.sessionStorage.setItem(`chat-composer-draft:${CONVO}`, '  ')
    expect(takeComposerDraft(CONVO)).toBeNull()
    expect(window.sessionStorage.length).toBe(0)
  })

  // #898 b12: a deleted conversation must not leave its draft key behind.
  it('clears the draft of a deleted conversation, and only that one', () => {
    saveComposerDraft(CONVO, 'And on Friday?')
    saveComposerDraft(OTHER_CONVO, 'Keep me')
    clearComposerDraft(CONVO)
    expect(window.sessionStorage.length).toBe(1)
    expect(takeComposerDraft(CONVO)).toBeNull()
    expect(takeComposerDraft(OTHER_CONVO)).toBe('Keep me')
  })

  it('clearing with a storage that throws costs nothing', () => {
    vi.spyOn(window.sessionStorage, 'removeItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    expect(() => clearComposerDraft(CONVO)).not.toThrow()
  })

  // Storage can be switched off or full; the reload goes ahead without it.
  it('a storage that throws costs only the draft', () => {
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError')
    })
    expect(() => saveComposerDraft(CONVO, 'And on Friday?')).not.toThrow()
    vi.spyOn(window.sessionStorage, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    expect(takeComposerDraft(CONVO)).toBeNull()
  })
})

describe('joinTexts', () => {
  it('puts each text on its own line, oldest first, and skips the blank ones', () => {
    expect(joinTexts(['Move my run', 'Something newer'])).toBe('Move my run\nSomething newer')
    expect(joinTexts(['Move my run', ''])).toBe('Move my run')
    expect(joinTexts(['', ' '])).toBe('')
  })
})

describe('declineReason', () => {
  const declined = (summary: string, reason: string) => ({
    content: denyLine(summary, reason),
    reason,
  })

  it('is the reason typed on a declined card, whole', () => {
    expect(declineReason(declined('Gym', 'too early'))).toBe('too early')
    expect(declineReason(declined('', 'too early'))).toBe('too early')
    expect(declineReason(declined('Gym', 'my reason: tired'))).toBe('my reason: tired')
    expect(declineReason(declined('Doctor reason: knee', 'tired'))).toBe('tired')
  })

  it('is null when none was typed, whatever the line reads', () => {
    expect(declineReason(declined('Gym', ''))).toBeNull()
    expect(declineReason(declined('Doctor reason: knee', ''))).toBeNull()
    expect(declineReason(declined('Gym', '  '))).toBeNull()
    expect(declineReason({ content: confirmedLine('Gym reason: x') })).toBeNull()
  })
})
