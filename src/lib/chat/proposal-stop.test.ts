import { proposalLines } from '@/lib/chat/proposal-lines'
import { SERIES_LEFT_OUT_NOTES } from '@/lib/chat/series-change'
import { describe, expect, it } from 'vitest'
import { alreadyDone } from './already-done'
import { MAX_CARD_SUMMARY_LENGTH } from './card-signal'
import { proposalTrace, stopAfterProposal } from './proposal-stop'

// cybond-specs#52: a step that drew a proposal card ends the turn; the card is
// the reply, and the person answers it before the model has anything to add.

interface FakeResult {
  readonly toolName: string
  readonly output: unknown
}

const EVENT = { title: 'Standup', date: '2027-01-05', start: '09:00', end: '10:00' }
const MEASURE = {
  measureId: '7d1c2b4e-1111-4222-8333-444455556666',
  measureName: 'Running',
  value: 5,
  unit: 'km',
  date: '2027-01-05',
  amount: '5 km',
}
// What a propose tool answers on a Retry for a change that is saved.
const SAVED = alreadyDone('Already on the calendar.')

const HABIT = {
  title: 'Evening reading',
  date: '2027-01-04',
  weeklyTarget: 2,
  sessions: [
    { day: 'Mon', date: '2027-01-04', start: '21:00', end: '21:20', minutes: 20 },
    { day: 'Wed', date: '2027-01-06', start: '21:00', end: '21:20', minutes: 20 },
  ],
}

interface FakePart {
  readonly type: string
  readonly toolName: string
}

function stepsEnding(...results: readonly FakeResult[]) {
  return stepsWith(results, [])
}

/** A last step with these successful results and these content parts (where a thrown tool shows). */
function stepsWith(results: readonly FakeResult[], content: readonly FakePart[]) {
  return {
    steps: [
      { toolResults: [], content: [] },
      { toolResults: results, content },
    ],
  } as unknown as Parameters<typeof stopAfterProposal>[0]
}

describe('stopAfterProposal', () => {
  it('stops after a step that drew an event card', () => {
    expect(stopAfterProposal(stepsEnding({ toolName: 'proposeEvent', output: EVENT }))).toBe(true)
  })

  it('stops after a step that drew an action card', () => {
    const action = { action: 'Delete the standup', description: 'Removes it' }
    expect(stopAfterProposal(stepsEnding({ toolName: 'proposeAction', output: action }))).toBe(true)
  })

  // cybond-specs#60: one proposeChanges call draws a card per change.
  it('stops after a step that drew change cards, and not after one that drew none', () => {
    const changes = { cards: [{ action: 'Delete Kite repair' }], notes: [], leftOut: {} }
    expect(stopAfterProposal(stepsEnding({ toolName: 'proposeChanges', output: changes }))).toBe(
      true,
    )
    const none = { error: 'No change left to propose.' }
    expect(stopAfterProposal(stepsEnding({ toolName: 'proposeChanges', output: none }))).toBe(false)
  })

  it('goes on when a change card left out an event already moved to another time', () => {
    const changes = { cards: [{ action: 'Delete Kite repair' }], notes: [] }
    const drawn = (leftOut: object) =>
      stepsEnding({ toolName: 'proposeChanges', output: { ...changes, leftOut } })
    expect(stopAfterProposal(drawn({ done: ['e1'], moved: ['e2'] }))).toBe(false)
    expect(stopAfterProposal(drawn({ done: ['e1'], fixed: ['e2'] }))).toBe(true)
  })

  it('stops after a step that drew a measure card', () => {
    expect(
      stopAfterProposal(stepsEnding({ toolName: 'proposeMeasureEntry', output: MEASURE })),
    ).toBe(true)
  })

  it('stops after a step that drew habit cards, and not when one habit was refused', () => {
    const drawn = { toolName: 'proposeHabit', output: HABIT }
    const refused = { toolName: 'proposeHabit', output: { error: 'Two sessions on Mon.' } }
    expect(stopAfterProposal(stepsEnding(drawn))).toBe(true)
    expect(stopAfterProposal(stepsEnding(drawn, drawn))).toBe(true)
    expect(stopAfterProposal(stepsEnding(refused))).toBe(false)
    expect(stopAfterProposal(stepsEnding(drawn, refused))).toBe(false)
  })

  it('stops when a proposal shares its step with a read tool', () => {
    expect(
      stopAfterProposal(
        stepsEnding(
          { toolName: 'getWeekSchedule', output: { events: [] } },
          { toolName: 'proposeEvent', output: EVENT },
        ),
      ),
    ).toBe(true)
  })

  it('keeps going after a proposal the tool refused, so the model can explain', () => {
    expect(
      stopAfterProposal(
        stepsEnding(
          { toolName: 'proposeEvent', output: { error: 'No template by that name' } },
          { toolName: 'proposeMeasureEntry', output: { error: 'No measure by that name' } },
        ),
      ),
    ).toBe(false)
  })

  it('keeps going when a sibling proposal in the step answered an error', () => {
    expect(
      stopAfterProposal(
        stepsEnding(
          { toolName: 'proposeEvent', output: EVENT },
          { toolName: 'proposeMeasureEntry', output: { error: 'No measure by that name' } },
        ),
      ),
    ).toBe(false)
  })

  // Cy may have to say what was not proposed: another equal check-in, a different end.
  it('keeps going when a sibling in the step answered already done, so the model can say so', () => {
    expect(
      stopAfterProposal(
        stepsEnding(
          { toolName: 'proposeEvent', output: SAVED },
          { toolName: 'proposeEvent', output: EVENT },
        ),
      ),
    ).toBe(false)
  })

  it('keeps going after a step of only already-done answers, so the model can reply', () => {
    for (const toolName of [
      'proposeEvent',
      'proposeAction',
      'proposeChanges',
      'proposeMeasureEntry',
    ]) {
      expect(stopAfterProposal(stepsEnding({ toolName, output: SAVED }))).toBe(false)
    }
  })

  it('keeps going when a card and an already-done answer share the step with an error', () => {
    expect(
      stopAfterProposal(
        stepsEnding(
          { toolName: 'proposeEvent', output: EVENT },
          { toolName: 'proposeEvent', output: SAVED },
          { toolName: 'proposeMeasureEntry', output: { error: 'No measure by that name' } },
        ),
      ),
    ).toBe(false)
  })

  it('keeps going when a sibling write in the step was refused', () => {
    for (const toolName of ['updateEvent', 'deleteEvent']) {
      expect(
        stopAfterProposal(
          stepsEnding(
            { toolName: 'proposeAction', output: { action: 'Move the gym session' } },
            { toolName, output: { error: 'That event is fixed' } },
          ),
        ),
      ).toBe(false)
    }
  })

  it('keeps going when a sibling tool in the step threw', () => {
    expect(
      stopAfterProposal(
        stepsWith(
          [{ toolName: 'proposeEvent', output: EVENT }],
          [
            { type: 'tool-result', toolName: 'proposeEvent' },
            { type: 'tool-error', toolName: 'getWeekSchedule' },
          ],
        ),
      ),
    ).toBe(false)
  })

  it('still stops when a sibling read answered a plain value', () => {
    expect(
      stopAfterProposal(
        stepsWith(
          [
            { toolName: 'proposeEvent', output: EVENT },
            { toolName: 'getStreak', output: 3 },
            { toolName: 'getWeekSchedule', output: null },
          ],
          [{ type: 'tool-result', toolName: 'proposeEvent' }],
        ),
      ),
    ).toBe(true)
  })

  it('keeps going after a step with only read tools', () => {
    expect(
      stopAfterProposal(stepsEnding({ toolName: 'getWeekSchedule', output: { events: [] } })),
    ).toBe(false)
  })

  it('keeps going when a drawn tool is not a proposal', () => {
    expect(stopAfterProposal(stepsEnding({ toolName: 'showWeekCalendar', output: {} }))).toBe(false)
  })

  it('keeps going before any step', () => {
    expect(
      stopAfterProposal({ steps: [] } as unknown as Parameters<typeof stopAfterProposal>[0]),
    ).toBe(false)
  })
})

/** A finished step: its text and its successful results, called in this order. */
function step(text: string, ...results: readonly FakeResult[]) {
  const toolResults = results.map((result, index) => ({ ...result, toolCallId: `c${index}` }))
  return {
    text,
    toolCalls: toolResults.map(({ toolCallId }) => ({ toolCallId })),
    toolResults,
    content: [],
  }
}

const traceOf = (only: ReturnType<typeof step>): string => proposalTrace([only])

describe('proposalTrace (cybond-specs#52)', () => {
  it('names each habit the step proposed, one line per card', () => {
    const walk = { ...HABIT, title: 'Walk', sessions: HABIT.sessions.slice(0, 1) }
    expect(
      traceOf(
        step(
          '',
          { toolName: 'proposeHabit', output: HABIT },
          { toolName: 'proposeHabit', output: walk },
        ),
      ),
    ).toBe(
      [
        'Proposed: Evening reading — habit from 2027-01-04, Mon 21:00–21:20, Wed 21:00–21:20',
        'Proposed: Walk — habit from 2027-01-04, Mon 21:00–21:20',
      ].join('\n'),
    )
  })

  it('names the event a text-less step proposed, noting a series', () => {
    expect(traceOf(step('', { toolName: 'proposeEvent', output: EVENT }))).toBe(
      'Proposed: Standup — 2027-01-05 09:00–10:00',
    )
    const weekly = { ...EVENT, recurrence: 'weekly', recurrenceDays: ['Tue'], color: 'teal' }
    expect(traceOf(step('', { toolName: 'proposeEvent', output: weekly }))).toBe(
      'Proposed: Standup — 2027-01-05 09:00–10:00 (recurring)',
    )
  })

  it('names an update or delete the step proposed, and a measure entry', () => {
    const action = { action: 'Delete the standup', entityType: 'event', date: '2027-01-05' }
    expect(traceOf(step('', { toolName: 'proposeAction', output: action }))).toBe(
      'Proposed: Delete the standup · 2027-01-05',
    )
    expect(traceOf(step('', { toolName: 'proposeMeasureEntry', output: MEASURE }))).toBe(
      'Proposed: Log 5 km for Running on 2027-01-05',
    )
  })

  it('names every proposal of the step, one line each, and skips the read tools', () => {
    expect(
      traceOf(
        step(
          '',
          { toolName: 'getWeekSchedule', output: { events: [] } },
          { toolName: 'proposeEvent', output: EVENT },
          { toolName: 'proposeMeasureEntry', output: MEASURE },
        ),
      ),
    ).toBe(
      'Proposed: Standup — 2027-01-05 09:00–10:00\nProposed: Log 5 km for Running on 2027-01-05',
    )
  })

  it('names every card one proposeChanges call drew, one line each, in order', () => {
    const changes = {
      cards: [
        { action: 'Delete Kite repair', date: '2031-06-03', time: '09:00–10:00' },
        { action: 'Move Seed swap', date: '2031-06-06', time: '08:00–09:00', detail: 'Was 07:00' },
      ],
      notes: ['1 change already made, left out.'],
      leftOut: { fixed: [], done: ['e9'], unknown: [], invalid: [] },
    }
    expect(
      traceOf(
        step(
          '',
          { toolName: 'proposeChanges', output: changes },
          { toolName: 'proposeEvent', output: EVENT },
        ),
      ),
    ).toBe(
      [
        'Proposed: Delete Kite repair · 2031-06-03 · 09:00–10:00',
        'Proposed: Move Seed swap · 2031-06-06 · 08:00–09:00 · Was 07:00',
        'Proposed: Standup — 2027-01-05 09:00–10:00',
      ].join('\n'),
    )
  })

  // cybond-specs#5: a typed answer to the card ("the last set was 6") changes one
  // number, so the history must hold them all.
  it('names a check-in with the numbers of every item, on one line', () => {
    const checkIn = {
      eventId: '11111111-1111-4111-8111-111111111111',
      title: 'Strength',
      startAt: '2027-01-05T09:00:00.000Z',
      planVersion: 'v1',
      routeId: 'main',
      results: [
        {
          itemId: 'push',
          status: 'partial',
          actual: { kind: 'sets', reps: [8, 8, 3] },
          note: 'last one\nhard',
        },
        { itemId: 'jog', status: 'skipped' },
      ],
      lines: [
        { name: 'Push-up', planned: '3 sets of 8', actual: 'Reps per set: 8, 8, 3' },
        { name: 'Jog', planned: '20 min' },
      ],
    }
    expect(traceOf(step('', { toolName: 'proposeCheckIn', output: checkIn }))).toBe(
      'Proposed: Check in Strength: 1 partly, 1 skipped. Push-up: partly, Reps per set: 8, 8, 3, note: last one hard; Jog: skipped',
    )
  })

  // cybond-specs#2: a typed answer ("make it 10") changes one part, so the
  // history must hold what the card showed.
  it('names a plan change with every line before and after, and stops the turn', () => {
    const planChange = {
      ...{
        eventId: '11111111-1111-4111-8111-111111111111',
        title: 'Strength',
        startAt: '2026-12-26T09:00:00.000Z',
        planVersion: 'v1',
        afterVersion: 'v2',
        change: { changes: [{ item: 'i1', action: 'drop' }] },
        newIds: [],
        lines: [{ action: 'drop', name: 'Jog', before: 'Jog: 20 min' }],
      },
      lines: [
        {
          action: 'swap',
          name: 'Jog',
          before: 'Jog: 20 min',
          newName: 'Swim',
          after: 'Swim: 15 min',
        },
        { action: 'drop', name: 'Plank', before: 'Plank: 2 × 30 s' },
      ],
    }
    const result = { toolName: 'proposePlanChange', output: planChange }
    expect(stopAfterProposal(stepsEnding(result))).toBe(true)
    const drawn = step('', result)
    expect(traceOf(drawn)).toBe(
      'Proposed: Change the plan of Strength: Jog to Swim, drop Plank. Jog: 20 min → Swim: 15 min; Plank: 2 × 30 s → dropped',
    )
    expect(traceOf(step('', { toolName: 'proposePlanChange', output: { error: 'No.' } }))).toBe('')
  })

  it('clips a long proposal at the cap', () => {
    const action = { action: 'Move the standup', detail: 'w'.repeat(MAX_CARD_SUMMARY_LENGTH) }
    const trace = traceOf(step('', { toolName: 'proposeAction', output: action }))
    expect(trace).toMatch(/^Proposed: Move the standup · w+…$/)
    expect(trace).toHaveLength('Proposed: '.length + MAX_CARD_SUMMARY_LENGTH)
  })

  it('still names the proposal when the step said something too', () => {
    const proposed = 'Proposed: Standup — 2027-01-05 09:00–10:00'
    expect(traceOf(step('How about 9?', { toolName: 'proposeEvent', output: EVENT }))).toBe(
      proposed,
    )
    expect(traceOf(step(' ', { toolName: 'proposeEvent', output: EVENT }))).toBe(proposed)
  })

  it('is empty when the turn did not stop at a card', () => {
    expect(traceOf(step('', { toolName: 'getWeekSchedule', output: { events: [] } }))).toBe('')
    expect(
      traceOf(
        step(
          '',
          { toolName: 'proposeEvent', output: EVENT },
          { toolName: 'proposeMeasureEntry', output: { error: 'Measure not found' } },
        ),
      ),
    ).toBe('')
  })

  it('names the drawn cards of a step that also answered already done, and only them', () => {
    expect(
      traceOf(
        step(
          '',
          { toolName: 'proposeEvent', output: SAVED },
          { toolName: 'proposeEvent', output: EVENT },
          { toolName: 'proposeChanges', output: SAVED },
          { toolName: 'proposeMeasureEntry', output: MEASURE },
          { toolName: 'proposeAction', output: SAVED },
        ),
      ),
    ).toBe(
      'Proposed: Standup — 2027-01-05 09:00–10:00\nProposed: Log 5 km for Running on 2027-01-05',
    )
  })

  // On a Retry the turn goes on after a card beside an already-done answer.
  it('names the cards of every step, one line each', () => {
    const mixed = step(
      '',
      { toolName: 'proposeEvent', output: SAVED },
      { toolName: 'proposeEvent', output: EVENT },
    )
    const next = step(
      '',
      { toolName: 'proposeEvent', output: EVENT },
      { toolName: 'proposeMeasureEntry', output: MEASURE },
    )
    expect(proposalTrace([mixed, step('That one is saved.')])).toBe(
      'Proposed: Standup — 2027-01-05 09:00–10:00',
    )
    expect(proposalTrace([mixed, next])).toBe(
      [
        'Proposed: Standup — 2027-01-05 09:00–10:00',
        'Proposed: Standup — 2027-01-05 09:00–10:00',
        'Proposed: Log 5 km for Running on 2027-01-05',
      ].join('\n'),
    )
  })

  it('is empty for a step of only already-done answers', () => {
    expect(
      traceOf(
        step(
          '',
          { toolName: 'proposeEvent', output: SAVED },
          { toolName: 'proposeMeasureEntry', output: SAVED },
        ),
      ),
    ).toBe('')
  })

  it('names the proposals in the order they were called, not the order they finished', () => {
    const called = step(
      '',
      { toolName: 'proposeMeasureEntry', output: MEASURE },
      { toolName: 'proposeEvent', output: EVENT },
    )
    const finished = { ...called, toolResults: called.toolResults.toReversed() }
    expect(traceOf(finished)).toBe(
      'Proposed: Log 5 km for Running on 2027-01-05\nProposed: Standup — 2027-01-05 09:00–10:00',
    )
  })

  it('skips a proposal output it cannot read', () => {
    expect(
      traceOf(
        step(
          '',
          { toolName: 'proposeEvent', output: { title: 'Standup' } },
          { toolName: 'proposeAction', output: { entityType: 'event' } },
          { toolName: 'proposeHabit', output: { title: 'Walk' } },
          { toolName: 'proposeCheckIn', output: { title: 'Strength' } },
          { toolName: 'proposePlanChange', output: { title: 'Strength' } },
          { toolName: 'proposeMeasureEntry', output: MEASURE },
        ),
      ),
    ).toBe('Proposed: Log 5 km for Running on 2027-01-05')
    expect(
      traceOf(
        step(
          '',
          { toolName: 'proposeMeasureEntry', output: { amount: '5 km' } },
          { toolName: 'proposeEvent', output: EVENT },
        ),
      ),
    ).toBe('Proposed: Standup — 2027-01-05 09:00–10:00')
  })
})

const SERIES_CARD = {
  seriesId: '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f',
  title: 'Kite practice',
  lines: ['Start: 07:00 → 06:30', 'Length: 60 → 45 min'],
  notes: ['Applies to upcoming sessions.'],
  changes: { startMinutes: 390, durationMin: 45 },
  version: 'a'.repeat(64),
}
const CHOIR_CARD = { ...SERIES_CARD, title: 'Choir', lines: ['Habit: off → on, 2 a week'] }

describe('the cards of one proposeSeriesChanges call', () => {
  const series = (leftOut: object, cards: readonly object[] = [SERIES_CARD, CHOIR_CARD]) => ({
    toolName: 'proposeSeriesChanges',
    output: { cards, notes: [], leftOut, zones: {} },
  })

  it('stops the turn, also with a series left out, and not for a refusal', () => {
    expect(stopAfterProposal(stepsEnding(series({})))).toBe(true)
    expect(stopAfterProposal(stepsEnding(series({ s3: SERIES_LEFT_OUT_NOTES.fixed })))).toBe(true)
    const none = { toolName: 'proposeSeriesChanges', output: { error: 'No card drawn.' } }
    expect(stopAfterProposal(stepsEnding(none))).toBe(false)
  })

  it('goes on when a confirmed card had already changed one of them', () => {
    const left = series({ s3: SERIES_LEFT_OUT_NOTES.confirmed })
    expect(stopAfterProposal(stepsEnding(left))).toBe(false)
  })

  it('names each card as its confirm line will, and none it cannot read', () => {
    expect(proposalLines('proposeSeriesChanges', series({}).output)).toEqual([
      'Proposed: Change series Kite practice · Start: 07:00 → 06:30 · Length: 60 → 45 min',
      'Proposed: Change series Choir · Habit: off → on, 2 a week',
    ])
    expect(proposalLines('proposeSeriesChanges', { cards: [{}], notes: [] })).toEqual([])
  })
})
