import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import {
  writePendingProposals,
  readPendingProposals,
  clearPendingProposals,
  cardSaveKey,
  type CarriedCheckIn,
  type CarriedPlanChange,
  type CarriedHabit,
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

const HABIT: CarriedHabit = {
  toolCallId: 'call-h',
  seriesId: '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
  proposal: {
    title: 'Evening reading',
    date: '2026-01-05',
    weeklyTarget: 1,
    sessions: [{ day: 'Mon', date: '2026-01-05', start: '21:00', end: '21:20', minutes: 20 }],
  },
}

// cybond-specs#5: a walk-through's card, decided or not.
const CHECK_IN: CarriedCheckIn = {
  toolCallId: 'call-w',
  outcome: 'confirmed',
  checkIn: {
    eventId: '11111111-1111-4111-8111-111111111111',
    title: 'Strength',
    startAt: '2026-12-26T09:00:00.000Z',
    planVersion: 'v1',
    routeId: 'main',
    results: [{ itemId: 'jog', status: 'skipped' }],
    lines: [{ name: 'Jog', planned: '20 min' }],
  },
}

// cybond-specs#2: a walk-through's plan change.
const PLAN_CHANGE: CarriedPlanChange = {
  toolCallId: 'call-p',
  outcome: 'confirmed',
  planChange: {
    eventId: '11111111-1111-4111-8111-111111111111',
    title: 'Strength',
    startAt: '2026-12-26T09:00:00.000Z',
    planVersion: 'v1',
    afterVersion: 'v2',
    change: { changes: [{ item: 'i1', action: 'drop' }] },
    newIds: [],
    lines: [{ action: 'drop', name: 'Jog', before: 'Jog: 20 min' }],
  },
}

describe('pending-proposals', () => {
  beforeEach(() => {
    window.sessionStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('write → read round-trip', () => {
    it('preserves all fields including recurrence metadata', () => {
      writePendingProposals(CONVERSATION_A, [singleProposal, recurringProposal])
      expect(readPendingProposals(CONVERSATION_A)).toEqual([singleProposal, recurringProposal])
    })

    it('preserves the template blocks, colour and name', () => {
      writePendingProposals(CONVERSATION_A, [templatedProposal])
      expect(readPendingProposals(CONVERSATION_A)).toEqual([templatedProposal])
    })

    it('preserves the mark of a reply that was still coming', () => {
      const marked = [{ ...singleProposal, unfinished: true }, recurringProposal]
      writePendingProposals(CONVERSATION_A, marked)
      expect(readPendingProposals(CONVERSATION_A)).toEqual(marked)
    })

    it('preserves a check-in card and its outcome', () => {
      writePendingProposals(CONVERSATION_A, [singleProposal, CHECK_IN])
      expect(readPendingProposals(CONVERSATION_A)).toEqual([singleProposal, CHECK_IN])
    })

    it('reads nothing back when the check-in is not one', () => {
      const bad = { ...CHECK_IN, checkIn: { ...CHECK_IN.checkIn, eventId: 'elsewhere' } }
      window.sessionStorage.setItem(STORAGE_KEY_A, JSON.stringify([bad]))
      expect(readPendingProposals(CONVERSATION_A)).toEqual([])
    })

    it('preserves a plan change and its outcome, and reads nothing back when it is not one', () => {
      writePendingProposals(CONVERSATION_A, [CHECK_IN, PLAN_CHANGE])
      expect(readPendingProposals(CONVERSATION_A)).toEqual([CHECK_IN, PLAN_CHANGE])
      const bad = { ...PLAN_CHANGE, planChange: { ...PLAN_CHANGE.planChange, plan: {} } }
      window.sessionStorage.setItem(STORAGE_KEY_A, JSON.stringify([bad]))
      expect(readPendingProposals(CONVERSATION_A)).toEqual([])
    })

    it('keeps a walk card’s save under its tool call', () => {
      expect(cardSaveKey(CHECK_IN)).toBe('call-w')
      expect(cardSaveKey(PLAN_CHANGE)).toBe('call-p')
    })

    it('serializes under the conversation-scoped storage key', () => {
      writePendingProposals(CONVERSATION_A, [singleProposal])
      expect(window.sessionStorage.getItem(STORAGE_KEY_A)).toBe(JSON.stringify([singleProposal]))
    })
  })

  describe('writePendingProposals', () => {
    it('writes nothing for an empty array (key stays absent)', () => {
      writePendingProposals(CONVERSATION_A, [])
      expect(window.sessionStorage.getItem(STORAGE_KEY_A)).toBeNull()
    })

    it('is a no-op under SSR (no window)', () => {
      vi.stubGlobal('window', undefined)
      // Guard returns before any storage access; nothing throws.
      expect(() => writePendingProposals(CONVERSATION_A, [singleProposal])).not.toThrow()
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

  describe('clearPendingProposals', () => {
    it('removes the key', () => {
      writePendingProposals(CONVERSATION_A, [singleProposal])
      clearPendingProposals(CONVERSATION_A)
      expect(window.sessionStorage.getItem(STORAGE_KEY_A)).toBeNull()
    })

    it('is a no-op under SSR (no window)', () => {
      vi.stubGlobal('window', undefined)
      expect(() => clearPendingProposals(CONVERSATION_A)).not.toThrow()
    })
  })

  describe('keyed isolation', () => {
    it('does not surface conversation A proposals under conversation B', () => {
      writePendingProposals(CONVERSATION_A, [singleProposal])
      expect(readPendingProposals(CONVERSATION_B)).toEqual([])
    })
  })
})

describe('a habit card', () => {
  beforeEach(() => window.sessionStorage.clear())

  it('crosses beside an event with its series id, its plan of each day and its marks', () => {
    const [session] = HABIT.proposal.sessions
    const details = [{ id: 'block-1', kind: 'note' as const, text: 'Bring tea', shared: false }]
    const habit: CarriedHabit = {
      ...HABIT,
      proposal: { ...HABIT.proposal, sessions: [{ ...session!, details }] },
      unfinished: true,
      questionId: 'asked',
    }
    const event = { ...singleProposal, createId: '7f0f0f0e-1111-4222-8333-444455556666' }
    writePendingProposals(CONVERSATION_A, [event, habit])
    expect(readPendingProposals(CONVERSATION_A)).toEqual([event, habit])
  })

  it.each([
    ['a proposal that is not one', { ...HABIT, proposal: { title: 'x' } }],
    ['a series id that is no uuid', { ...HABIT, seriesId: 'mine' }],
    ['an event id that is no uuid', { ...singleProposal, createId: 'mine' }],
  ])('reads %s as nothing', (_, stored) => {
    window.sessionStorage.setItem(STORAGE_KEY_A, JSON.stringify([stored]))
    expect(readPendingProposals(CONVERSATION_A)).toEqual([])
  })
})

// Site data blocked in the browser: even reading the property throws.
it('carries nothing, and never throws, when session storage is blocked', () => {
  vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
    throw new DOMException('blocked', 'SecurityError')
  })
  expect(() => writePendingProposals(CONVERSATION_A, [singleProposal])).not.toThrow()
  expect(readPendingProposals(CONVERSATION_A)).toEqual([])
  expect(() => clearPendingProposals(CONVERSATION_A)).not.toThrow()
  vi.restoreAllMocks()
})

describe('a decided card', () => {
  afterEach(() => clearPendingProposals(CONVERSATION_A))

  it.each(['confirmed', 'denied'] as const)('keeps its %s outcome on an event', (outcome) => {
    writePendingProposals(CONVERSATION_A, [{ ...singleProposal, outcome }])
    expect(readPendingProposals(CONVERSATION_A)).toEqual([{ ...singleProposal, outcome }])
  })

  it('is refused whole with an outcome no press gives', () => {
    window.sessionStorage.setItem(
      STORAGE_KEY_A,
      JSON.stringify([{ ...singleProposal, outcome: 'saved' }]),
    )
    expect(readPendingProposals(CONVERSATION_A)).toEqual([])
  })
})
