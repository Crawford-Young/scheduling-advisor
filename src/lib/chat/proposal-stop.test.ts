import { describe, expect, it } from 'vitest'
import { stopAfterProposal } from './proposal-stop'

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

  it('stops after a step that drew a measure card', () => {
    expect(
      stopAfterProposal(stepsEnding({ toolName: 'proposeMeasureEntry', output: MEASURE })),
    ).toBe(true)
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
