import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveComposerDraft, takeComposerDraft } from './composer-draft'
import { clearKeptChat } from './kept-chat'
import { keepOpenCard, openCards } from './open-cards'
import { readPendingProposals, writePendingProposals } from './pending-proposals'

const EVENT = {
  toolCallId: 'call-e',
  title: 'Dentist',
  date: '2027-01-05',
  start: '14:00',
  end: '15:00',
}
const CONVERSATIONS = ['conv-a', 'conv-b'] as const

describe('clearKeptChat', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.sessionStorage.clear()
    window.localStorage.clear()
  })

  it('clears the cards and the draft of every conversation, and nothing else', () => {
    for (const id of CONVERSATIONS) {
      writePendingProposals(id, [EVENT])
      keepOpenCard(id, EVENT)
      saveComposerDraft(id, 'And on Friday?')
    }
    // Keys that only resemble the chat's own, and one in the other storage.
    window.sessionStorage.setItem('cybond-quote-rotation', '[1]')
    window.sessionStorage.setItem('old-chat-composer-draft:conv-a', 'kept')
    window.localStorage.setItem('chat-composer-draft:conv-a', 'kept')

    clearKeptChat()

    for (const id of CONVERSATIONS) {
      expect(readPendingProposals(id)).toEqual([])
      expect(openCards(id)).toEqual([])
      expect(takeComposerDraft(id)).toBeNull()
    }
    expect(Object.keys(window.sessionStorage).sort()).toEqual([
      'cybond-quote-rotation',
      'old-chat-composer-draft:conv-a',
    ])
    expect(window.localStorage).toHaveLength(1)
  })

  it('does not throw when storage is blocked, and still forgets the cards', () => {
    keepOpenCard('conv-a', EVENT)
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    expect(clearKeptChat).not.toThrow()
    expect(openCards('conv-a')).toEqual([])
  })
})
