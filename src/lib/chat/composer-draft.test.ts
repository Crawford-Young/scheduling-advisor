import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearComposerDraft, saveComposerDraft, takeComposerDraft } from './composer-draft'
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

  // sessionStorage is untrusted input: anything a send could not carry is
  // dropped, and dropped for good.
  it('drops a stored text no send could carry', () => {
    saveComposerDraft(CONVO, 'x'.repeat(MAX_CHAT_MESSAGE_LENGTH + 1))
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
