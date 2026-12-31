import type { UIMessage } from 'ai'
import { describe, expect, it } from 'vitest'
import {
  actionCardSummary,
  confirmedLine,
  confirmedLines,
  confirmLine,
  denyLine,
  eventCardSummary,
  habitCardSummary,
  MAX_CARD_SUMMARY_LENGTH,
  measureCardSummary,
  proposedLine,
} from '@/lib/chat/card-signal'
import {
  PLAN_CHANGE_TOOL_NAME,
  planChangeCardSummary,
  type PlanChangeProposal,
} from '@/lib/chat/plan-change'
import { planChangeProposedLine } from '@/lib/chat/proposal-lines'
import { seriesChangeSummary } from '@/lib/chat/series-change'
import { savedCardLines } from '@/lib/chat/saved-card-lines'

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
  return Object.fromEntries(savedCardLines(messages as unknown as UIMessage[]))
}

describe('savedCardLines', () => {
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
    [
      'followed by the save of another kind of card',
      [proposes(ROW), says('user', '[CONFIRMED] Lunch')],
    ],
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

const EVENT_CARD = {
  title: 'Standup',
  date: '2027-01-05',
  start: '09:00',
  end: '10:00',
  recurring: false,
}
const EVENT_LINE = eventCardSummary(EVENT_CARD)
const HABIT_LINE = habitCardSummary({
  title: 'Strength',
  date: '2027-01-04',
  sessions: [{ day: 'Mon', start: '18:00', end: '18:30' }],
})
const RUN = { amount: '5 km', measureName: 'Running', date: '2027-01-05' }
const DELETE = actionCardSummary({ action: 'Delete Standup', date: '2027-01-05', time: '09:00' })

const replies = (...summaries: string[]) =>
  says('assistant', summaries.map((summary) => proposedLine(summary)).join('\n'))
const sends = (...summaries: string[]) => says('user', confirmedLines(summaries))

describe('savedCardLines for the other cards', () => {
  it.each([
    ['event', EVENT_LINE],
    ['habit', HABIT_LINE],
    ['action', DELETE],
  ])('reads a confirmed %s card as confirmed', (_, summary) => {
    expect(saved(replies(summary), sends(summary))).toEqual({ 0: `Confirmed: ${summary}` })
  })

  it('reads a confirmed measure card as logged', () => {
    const rows = [replies(measureCardSummary(RUN, false)), sends(measureCardSummary(RUN, true))]
    expect(saved(...rows)).toEqual({ 0: measureCardSummary(RUN, true) })
  })

  it('reads a confirmed check-in card as checked in, with its numbers', () => {
    const reply = says('assistant', proposedLine('Check in Strength: 1 done', 'Row: done, 8 reps'))
    expect(saved(reply, sends('Checked in Strength: 1 done'))).toEqual({
      0: 'Checked in Strength: 1 done. Row: done, 8 reps',
    })
  })

  it('reads a cut check-in card as checked in', () => {
    const title = 'w'.repeat(MAX_CARD_SUMMARY_LENGTH)
    const reply = says('assistant', proposedLine(`Check in ${title}: 1 done`))
    const shown = saved(reply, sends(`Checked in ${title}: 1 done`))[0]
    expect(shown).toMatch(/^Checked in w+…$/)
  })

  it('gives each card of one reply its own result', () => {
    const measure = measureCardSummary(RUN, false)
    const rows = [
      replies(EVENT_LINE, DELETE, measure),
      says('user', denyLine(DELETE, 'keep it')),
      sends(EVENT_LINE),
    ]
    expect(saved(...rows)).toEqual({
      0: `Confirmed: ${EVENT_LINE}\nProposed: ${DELETE}\nProposed: ${measure}`,
    })
  })

  it('reads every line of a "Confirm all"', () => {
    expect(saved(replies(EVENT_LINE, DELETE), sends(EVENT_LINE, DELETE))).toEqual({
      0: `Confirmed: ${EVENT_LINE}\nConfirmed: ${DELETE}`,
    })
  })

  it('reads two identical cards as confirmed one save at a time', () => {
    expect(saved(replies(DELETE, DELETE), sends(DELETE))).toEqual({
      0: `Proposed: ${DELETE}\nConfirmed: ${DELETE}`,
    })
    expect(saved(replies(DELETE, DELETE), sends(DELETE, DELETE))).toEqual({
      0: `Confirmed: ${DELETE}\nConfirmed: ${DELETE}`,
    })
  })

  it('gives the save to the card on screen that sent it, not an earlier stored line', () => {
    const output = { ...EVENT_CARD, recurring: undefined }
    const drawn = draws(output, 'output-available', 'proposeEvent')
    expect(saved(replies(EVENT_LINE), drawn, sends(EVENT_LINE))).toEqual({})
  })

  it.each<[string, readonly Row[]]>([
    ['unanswered', [replies(EVENT_LINE)]],
    ['declined', [replies(EVENT_LINE), says('user', denyLine(EVENT_LINE, ''))]],
    ['sent to Cy to make', [replies(DELETE), says('user', confirmLine(DELETE))]],
    ['confirmed for another time', [replies(EVENT_LINE), sends(`${EVENT_LINE} (recurring)`)]],
    ['followed by another card’s save', [replies(HABIT_LINE), sends(EVENT_LINE)]],
  ])('keeps a card that is %s', (_, rows) => {
    expect(saved(...rows)).toEqual({})
  })

  it('leaves the messages it reads as they are', () => {
    const messages = [
      { id: '0', role: 'assistant', parts: [{ type: 'text', text: `Proposed: ${DELETE}` }] },
      { id: '1', role: 'user', parts: [{ type: 'text', text: confirmedLine(DELETE) }] },
    ] as unknown as UIMessage[]
    const before = JSON.stringify(messages)
    expect(savedCardLines(messages).size).toBe(1)
    expect(JSON.stringify(messages)).toBe(before)
  })
})

describe('savedCardLines: a series card', () => {
  const summaries = [
    seriesChangeSummary({ title: 'Kite practice', lines: ['Start: 07:00 → 06:30'] }),
    seriesChangeSummary({ title: 'Choir', lines: ['Habit: off → on, 2 a week'] }),
    seriesChangeSummary({ title: 'Chess', lines: ['Length: 60 → 45 min'] }),
  ]
  const row = (id: string, role: 'user' | 'assistant', text: string): UIMessage => ({
    id,
    role,
    parts: [{ type: 'text', text }],
  })
  const reply = row('a1', 'assistant', summaries.map((summary) => proposedLine(summary)).join('\n'))

  it('reads confirmed after a reload, and keeps the words of one declined or open', () => {
    const shown = savedCardLines([
      reply,
      row('u1', 'user', denyLine(summaries[1]!, 'Too much')),
      row('u2', 'user', confirmedLines([summaries[0]!])),
    ])
    expect(shown.get('a1')!.split('\n')).toEqual([
      'Confirmed: Change series Kite practice · Start: 07:00 → 06:30',
      'Proposed: Change series Choir · Habit: off → on, 2 a week',
      'Proposed: Change series Chess · Length: 60 → 45 min',
    ])
  })
})
