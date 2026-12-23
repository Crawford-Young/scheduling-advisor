import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import {
  forgetPending,
  keepPendingHabit,
  keepPendingProposal,
  readPendingHabits,
  readPendingProposals,
  takePendingProposal,
  type PendingHabit,
} from './pending-proposals'
import type { EventProposal } from '@/components/chat/tool-result-renderer'

const CONVERSATION_A = 'conv-a'
const CONVERSATION_B = 'conv-b'
const STORAGE_KEY_A = 'chat-pending-proposals:conv-a'

const singleProposal: EventProposal = {
  toolCallId: 'call-1',
  title: 'Dentist',
  date: '2026-06-03',
  start: '14:00',
  end: '15:00',
}

const recurringProposal: EventProposal = {
  toolCallId: 'call-2',
  title: 'Standup',
  date: '2026-06-01',
  start: '09:00',
  end: '09:15',
  description: 'daily sync',
  recurrence: 'weekly',
  recurrenceDays: ['Mon', 'Fri'],
  recurrenceCount: 8,
}

// cybond-specs#45: a proposal built from a template carries its blocks,
// colour and name across the expand handoff.
const templatedProposal: EventProposal = {
  toolCallId: 'call-3',
  title: 'Legs',
  date: '2026-06-04',
  start: '18:00',
  end: '19:30',
  details: [
    {
      id: 'b6a1e3f0-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
      kind: 'checklist',
      label: 'Warm-up',
      items: [{ id: 'c7b2f4a1-2d3e-4f60-9b0c-1d2e3f4a5b6c', text: 'Hips', done: false }],
      shared: false,
    },
  ],
  color: null,
  templateName: 'Leg day',
}

const HABIT: PendingHabit = {
  toolCallId: 'call-h',
  seriesId: '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
  proposal: {
    title: 'Evening reading',
    date: '2026-01-05',
    weeks: 8,
    weeklyTarget: 1,
    sessions: [
      {
        day: 'Mon',
        date: '2026-01-05',
        start: '21:00',
        end: '21:20',
        minutes: 20,
        details: [{ id: 'block-1', kind: 'note', text: 'Bring tea', shared: false }],
      },
    ],
  },
}

describe('pending-proposals', () => {
  beforeEach(() => {
    window.sessionStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('keep, then read', () => {
    it('preserves all fields including recurrence metadata', () => {
      keepPendingProposal(CONVERSATION_A, singleProposal)
      keepPendingProposal(CONVERSATION_A, recurringProposal)
      expect(readPendingProposals(CONVERSATION_A)).toEqual([singleProposal, recurringProposal])
    })

    it('preserves the template blocks, colour and name', () => {
      keepPendingProposal(CONVERSATION_A, templatedProposal)
      expect(readPendingProposals(CONVERSATION_A)).toEqual([templatedProposal])
    })

    it('serializes under the conversation-scoped storage key', () => {
      keepPendingProposal(CONVERSATION_A, singleProposal)
      expect(window.sessionStorage.getItem(STORAGE_KEY_A)).toBe(JSON.stringify([singleProposal]))
    })
  })

  describe('keepPendingProposal', () => {
    it('keeps one copy per card, the newest', () => {
      keepPendingProposal(CONVERSATION_A, singleProposal)
      keepPendingProposal(CONVERSATION_A, recurringProposal)
      keepPendingProposal(CONVERSATION_A, { ...singleProposal, title: 'Dentist, moved' })
      expect(readPendingProposals(CONVERSATION_A)).toEqual([
        recurringProposal,
        { ...singleProposal, title: 'Dentist, moved' },
      ])
    })

    it('replaces a stored value that cannot be read', () => {
      window.sessionStorage.setItem(STORAGE_KEY_A, '{not valid json')
      keepPendingProposal(CONVERSATION_A, singleProposal)
      expect(readPendingProposals(CONVERSATION_A)).toEqual([singleProposal])
    })
  })

  describe('readPendingProposals', () => {
    it('returns [] when the key is absent', () => {
      expect(readPendingProposals(CONVERSATION_A)).toEqual([])
    })

    it('returns [] for malformed JSON', () => {
      window.sessionStorage.setItem(STORAGE_KEY_A, '{not valid json')
      expect(readPendingProposals(CONVERSATION_A)).toEqual([])
    })

    it('returns [] for a schema-invalid payload', () => {
      window.sessionStorage.setItem(STORAGE_KEY_A, JSON.stringify([{ toolCallId: 42 }]))
      expect(readPendingProposals(CONVERSATION_A)).toEqual([])
    })

    it('drops an unreadable entry alone, and keeps the rest', () => {
      const stored = [singleProposal, { toolCallId: 42 }, null, recurringProposal]
      window.sessionStorage.setItem(STORAGE_KEY_A, JSON.stringify(stored))
      expect(readPendingProposals(CONVERSATION_A)).toEqual([singleProposal, recurringProposal])
    })

    it.each([0, 0.5, -1])('drops a card that repeats %d times', (recurrenceCount) => {
      const bad = { ...recurringProposal, recurrence: 'daily', recurrenceCount }
      window.sessionStorage.setItem(STORAGE_KEY_A, JSON.stringify([bad, singleProposal]))
      expect(readPendingProposals(CONVERSATION_A)).toEqual([singleProposal])
    })

    it('returns [] for a stored value that is no list', () => {
      window.sessionStorage.setItem(STORAGE_KEY_A, JSON.stringify(singleProposal))
      expect(readPendingProposals(CONVERSATION_A)).toEqual([])
    })

    it('returns [] when the carried blocks are not a valid detail list', () => {
      const bad = { ...templatedProposal, details: [{ kind: 'html', html: '<b>x</b>' }] }
      window.sessionStorage.setItem(STORAGE_KEY_A, JSON.stringify([bad]))
      expect(readPendingProposals(CONVERSATION_A)).toEqual([])
    })

    it('returns [] under SSR (no window)', () => {
      vi.stubGlobal('window', undefined)
      expect(readPendingProposals(CONVERSATION_A)).toEqual([])
    })
  })

  describe('forgetPending', () => {
    it('removes that card only, and the key with the last one', () => {
      keepPendingProposal(CONVERSATION_A, singleProposal)
      keepPendingProposal(CONVERSATION_A, recurringProposal)
      forgetPending(CONVERSATION_A, 'call-1')
      expect(readPendingProposals(CONVERSATION_A)).toEqual([recurringProposal])
      forgetPending(CONVERSATION_A, 'call-2')
      expect(window.sessionStorage).toHaveLength(0)
    })
  })

  describe('takePendingProposal', () => {
    it('removes the card at once, and puts it back only when asked', () => {
      keepPendingProposal(CONVERSATION_A, singleProposal)
      keepPendingProposal(CONVERSATION_A, recurringProposal)
      const putBack = takePendingProposal(CONVERSATION_A, 'call-1')
      expect(readPendingProposals(CONVERSATION_A)).toEqual([recurringProposal])
      putBack()
      expect(readPendingProposals(CONVERSATION_A)).toEqual([recurringProposal, singleProposal])
    })

    it('puts nothing back once the card was forgotten', () => {
      keepPendingProposal(CONVERSATION_A, singleProposal)
      keepPendingProposal(CONVERSATION_B, singleProposal)
      const putBackA = takePendingProposal(CONVERSATION_A, 'call-1')
      const putBackB = takePendingProposal(CONVERSATION_B, 'call-1')
      forgetPending(CONVERSATION_A, 'call-1')
      putBackA()
      putBackB()
      expect(readPendingProposals(CONVERSATION_A)).toEqual([])
      expect(readPendingProposals(CONVERSATION_B)).toEqual([singleProposal])
    })

    it('puts nothing back for a card that was not kept', () => {
      takePendingProposal(CONVERSATION_A, 'call-1')()
      expect(window.sessionStorage).toHaveLength(0)
    })
  })

  describe('keyed isolation', () => {
    it('does not surface conversation A proposals under conversation B', () => {
      keepPendingProposal(CONVERSATION_A, singleProposal)
      expect(readPendingProposals(CONVERSATION_B)).toEqual([])
    })
  })
})

// An undecided habit card crosses to /chat the same way, with the id its series
// will be made under: a second Confirm of the same habit then creates nothing new.
describe('pending habits', () => {
  const KEY = 'chat-pending-habits:conv-a'

  beforeEach(() => window.sessionStorage.clear())
  afterEach(() => vi.unstubAllGlobals())

  it('carries the proposal and its series id, for that conversation only', () => {
    keepPendingHabit(CONVERSATION_A, HABIT)
    expect(readPendingHabits(CONVERSATION_A)).toEqual([HABIT])
    expect(readPendingHabits(CONVERSATION_B)).toEqual([])
    expect(readPendingProposals(CONVERSATION_A)).toEqual([])
  })

  it.each([
    ['malformed JSON', '{not json'],
    ['a proposal that is not one', JSON.stringify([{ ...HABIT, proposal: { title: 'x' } }])],
    ['a series id that is no uuid', JSON.stringify([{ ...HABIT, seriesId: 'mine' }])],
  ])('reads %s as nothing', (_, stored) => {
    window.sessionStorage.setItem(KEY, stored)
    expect(readPendingHabits(CONVERSATION_A)).toEqual([])
  })

  it('drops an unreadable entry alone, and keeps the rest', () => {
    const stored = [{ ...HABIT, toolCallId: 'call-x', proposal: { title: 'x' } }, HABIT]
    window.sessionStorage.setItem(KEY, JSON.stringify(stored))
    expect(readPendingHabits(CONVERSATION_A)).toEqual([HABIT])
  })

  it('is forgotten by its card id, apart from the events', () => {
    keepPendingProposal(CONVERSATION_A, singleProposal)
    keepPendingHabit(CONVERSATION_A, HABIT)
    forgetPending(CONVERSATION_A, HABIT.toolCallId)
    expect(readPendingHabits(CONVERSATION_A)).toEqual([])
    expect(readPendingProposals(CONVERSATION_A)).toEqual([singleProposal])
  })

  it('does nothing under SSR', () => {
    vi.stubGlobal('window', undefined)
    expect(() => keepPendingHabit(CONVERSATION_A, HABIT)).not.toThrow()
    expect(readPendingHabits(CONVERSATION_A)).toEqual([])
  })
})

describe('session storage that cannot be used', () => {
  function expectNothingThrows(): void {
    expect(() => keepPendingProposal(CONVERSATION_A, singleProposal)).not.toThrow()
    expect(() => keepPendingHabit(CONVERSATION_A, HABIT)).not.toThrow()
    expect(readPendingProposals(CONVERSATION_A)).toEqual([])
    expect(readPendingHabits(CONVERSATION_A)).toEqual([])
    expect(() => forgetPending(CONVERSATION_A, 'call-1')).not.toThrow()
  }

  beforeEach(() => {
    window.sessionStorage.clear()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // Site data blocked in the browser: even reading the property throws.
  it('carries nothing when it is blocked, and never throws', () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    expectNothingThrows()
  })

  function useStorage(methods: Partial<Storage>): void {
    const empty = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    vi.spyOn(window, 'sessionStorage', 'get').mockReturnValue({ ...empty, ...methods } as Storage)
  }
  function refuse(reason: string): () => never {
    return () => {
      throw new DOMException('refused', reason)
    }
  }

  it('carries nothing when it is full, and never throws', () => {
    useStorage({ setItem: refuse('QuotaExceededError') })
    expectNothingThrows()
  })

  it.each(['getItem', 'setItem', 'removeItem'])('never throws when %s is refused', (method) => {
    useStorage({ [method]: refuse('SecurityError') })
    expectNothingThrows()
  })
})
