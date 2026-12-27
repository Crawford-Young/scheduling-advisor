import type { UIMessage } from 'ai'
import { describe, expect, it } from 'vitest'
import { confirmedLine, denyLine, MAX_CARD_SUMMARY_LENGTH } from '@/lib/chat/card-signal'
import {
  PLAN_CHANGE_TOOL_NAME,
  planChangeCardSummary,
  type PlanChangeProposal,
} from '@/lib/chat/plan-change'
import { planChangeProposedLine, savedPlanLines } from '@/lib/chat/saved-plan-lines'

// A stored reply holds its plan card as a `Proposed: …` line. Once the
// conversation also holds the line that card sends after its save, the reply
// reads as done. Only what is shown changes, never a stored row.

const EVENT = '11111111-1111-4111-8111-111111111111'

function change(name: string, after: string, title = 'Strength'): PlanChangeProposal {
  return {
    eventId: EVENT,
    title,
    startAt: '2026-12-26T09:00:00.000Z',
    planVersion: 'v1',
    afterVersion: 'v2',
    change: { changes: [{ item: 'i1', action: 'lower', sets: 2 }] },
    newIds: [],
    lines: [{ action: 'lower', name, before: '3 sets of 8', after }],
  }
}

const ROW = change('Row', '2 sets of 8')
/** The same words as `ROW` on its summary, with other numbers. */
const LIGHTER_ROW = change('Row', '1 set of 8')
const SQUAT = change('Squat', '2 sets of 8')
const PROPOSED_ROW = 'Proposed: Change the plan of Strength: less Row. 3 sets of 8 → 2 sets of 8'
const DONE_ROW = 'Changed the plan of Strength: less Row. 3 sets of 8 → 2 sets of 8'

const says = (role: 'user' | 'assistant', text: string) => ({ role, text })
const proposes = (card: PlanChangeProposal) => says('assistant', planChangeProposedLine(card))
const confirms = (card: PlanChangeProposal) =>
  says('user', confirmedLine(planChangeCardSummary(card, true)))
const denies = (card: PlanChangeProposal, reason = '') =>
  says('user', denyLine(planChangeCardSummary(card, false), reason))
/** A reply whose card is on screen: its proposal is a tool part, not text. */
const draws = (output: unknown, state = 'output-available', tool = PLAN_CHANGE_TOOL_NAME) => ({
  role: 'assistant' as const,
  part: { type: `tool-${tool}`, toolCallId: 'c1', state, input: {}, output },
})

type Row = ReturnType<typeof says> | ReturnType<typeof draws>

/** What reads as done, by the row's place in the chat. */
function saved(...rows: readonly Row[]): Record<string, string> {
  const messages = rows.map((row, index) => ({
    id: String(index),
    role: row.role,
    parts: ['part' in row ? row.part : { type: 'text', text: row.text }],
  }))
  return Object.fromEntries(savedPlanLines(messages as unknown as UIMessage[]))
}

describe('savedPlanLines', () => {
  it('names the proposal as the reply stores it', () => {
    expect(planChangeProposedLine(ROW)).toBe(PROPOSED_ROW)
  })

  it('reads a proposal as done once its save is on record', () => {
    expect(saved(proposes(ROW), confirms(ROW))).toEqual({ 0: DONE_ROW })
  })

  it('keeps the rest of the reply', () => {
    const reply = says('assistant', `Let's go lighter.\n\n${PROPOSED_ROW}`)
    expect(saved(reply, confirms(ROW))).toEqual({ 0: `Let's go lighter.\n\n${DONE_ROW}` })
  })

  it.each<[string, readonly Row[]]>([
    ['undecided', [proposes(ROW)]],
    ['declined', [proposes(ROW), denies(ROW)]],
    ['answered in words', [proposes(ROW), says('user', 'yes, change it')]],
    ['followed by the save of another change', [proposes(ROW), confirms(SQUAT)]],
    ['drawn after the save', [confirms(ROW), proposes(ROW)]],
    [
      'confirmed only in the words of a reply',
      [proposes(ROW), says('assistant', confirms(ROW).text)],
    ],
    ['of another kind', [says('assistant', 'Proposed: Lunch'), says('user', '[CONFIRMED] Lunch')]],
    ['confirmed inside other words', [proposes(ROW), says('user', `Hi\n${confirms(ROW).text}`)]],
  ])('leaves a proposal that is %s', (_, rows) => {
    expect(saved(...rows)).toEqual({})
  })

  it('marks the one confirmed of two proposals in one reply', () => {
    const both = says('assistant', [ROW, SQUAT].map(planChangeProposedLine).join('\n'))
    expect(saved(both, confirms(ROW))).toEqual({
      0: `${DONE_ROW}\n${planChangeProposedLine(SQUAT)}`,
    })
  })

  it.each(['', 'even lighter', 'it is reason: enough'])(
    'marks the revised proposal after the first was declined (%j)',
    (reason) => {
      const rows = [proposes(ROW), denies(ROW, reason), proposes(LIGHTER_ROW), confirms(ROW)]
      const done = saved(...rows)
      // A reason that holds the marker is not told apart, so nothing is claimed.
      expect(Object.keys(done)).toEqual(reason.includes('reason:') ? [] : ['2'])
    },
  )

  it('claims nothing when the save fits two proposals that differ', () => {
    expect(saved(proposes(ROW), proposes(LIGHTER_ROW), confirms(ROW))).toEqual({})
    expect(saved(proposes(ROW), proposes(LIGHTER_ROW), denies(ROW), confirms(LIGHTER_ROW))).toEqual(
      {},
    )
  })

  it('marks the newest of two proposals of the same change', () => {
    expect(saved(proposes(ROW), proposes(ROW), confirms(ROW))).toEqual({ 1: DONE_ROW })
  })

  it('a save leaves every earlier proposal out of date, so none is marked later', () => {
    expect(saved(proposes(ROW), proposes(SQUAT), confirms(SQUAT), confirms(ROW))).toEqual({
      1: planChangeProposedLine(SQUAT).replace('Proposed: Change', 'Changed'),
    })
  })

  it('a card on screen can be the one that was saved', () => {
    expect(saved(proposes(ROW), draws(LIGHTER_ROW), confirms(LIGHTER_ROW))).toEqual({})
    expect(saved(draws(ROW), confirms(ROW))).toEqual({})
  })

  it.each([
    ['still being made', draws(LIGHTER_ROW, 'input-available')],
    ['refused', draws({ error: 'Not now' })],
    ['of another tool', draws(LIGHTER_ROW, 'output-available', 'proposeEvent')],
  ])('a tool part %s is no proposal', (_, part) => {
    expect(saved(proposes(ROW), part, confirms(ROW))).toEqual({ 0: DONE_ROW })
  })

  it('matches a summary cut for length', () => {
    const long = change('Row', '2 sets of 8', 'S'.repeat(MAX_CARD_SUMMARY_LENGTH))
    expect(confirms(long).text.endsWith('…')).toBe(true)
    expect(Object.keys(saved(proposes(long), confirms(long)))).toEqual(['0'])
  })
})
