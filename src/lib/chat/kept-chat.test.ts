import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveComposerDraft, takeComposerDraft } from './composer-draft'
import { clearKeptChat } from './kept-chat'
import {
  keepPendingHabit,
  keepPendingProposal,
  readPendingHabits,
  readPendingProposals,
  takePendingProposal,
} from './pending-proposals'

const CONVERSATIONS = ['conv-a', 'conv-b'] as const

describe('clearKeptChat', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.sessionStorage.clear()
    window.localStorage.clear()
  })

  it('clears the cards and the draft of every conversation, and nothing else', () => {
    for (const id of CONVERSATIONS) {
      keepPendingProposal(id, {
        toolCallId: 'call-e',
        title: 'Dentist',
        date: '2027-01-05',
        start: '14:00',
        end: '15:00',
      })
      keepPendingHabit(id, {
        toolCallId: 'call-h',
        seriesId: '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
        proposal: {
          title: 'Reading',
          date: '2027-01-04',
          weeklyTarget: 1,
          sessions: [{ day: 'Mon', date: '2027-01-04', start: '21:00', end: '21:20', minutes: 20 }],
        },
      })
      saveComposerDraft(id, 'And on Friday?')
    }
    // Keys that only resemble the chat's own, and one in the other storage.
    window.sessionStorage.setItem('cybond-quote-rotation', '[1]')
    window.sessionStorage.setItem('old-chat-composer-draft:conv-a', 'kept')
    window.localStorage.setItem('chat-composer-draft:conv-a', 'kept')

    clearKeptChat()

    for (const id of CONVERSATIONS) {
      expect(readPendingProposals(id)).toEqual([])
      expect(readPendingHabits(id)).toEqual([])
      expect(takeComposerDraft(id)).toBeNull()
    }
    expect(Object.keys(window.sessionStorage).sort()).toEqual([
      'cybond-quote-rotation',
      'old-chat-composer-draft:conv-a',
    ])
    expect(window.localStorage).toHaveLength(1)
  })

  it('lets no card back whose Confirm is refused after the clearing', () => {
    keepPendingProposal('conv-a', {
      toolCallId: 'call-e',
      title: 'Dentist',
      date: '2027-01-05',
      start: '14:00',
      end: '15:00',
    })
    const putBack = takePendingProposal('conv-a', 'call-e')
    clearKeptChat()
    putBack()
    expect(window.sessionStorage).toHaveLength(0)
  })

  it('does not throw when storage is blocked', () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    expect(clearKeptChat).not.toThrow()
  })
})
