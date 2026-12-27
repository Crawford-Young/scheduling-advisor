import { describe, expect, it } from 'vitest'
import {
  createTurnTally,
  isStoppedEarlyMessage,
  STOPPED_EARLY_METADATA,
  STOPPED_EARLY_NOTE,
  stepsEnding,
  type TurnEnding,
  type TurnPart,
} from '@/lib/chat/turn-ending'

// cybond-specs#60: how a finished turn ended, read from its steps. A turn whose
// LAST step was cut by the output cap (finish 'length') or said nothing failed,
// unless it drew a card (answered) or wrote to the calendar (answered, and Cy
// stopped early: its Retry would write twice).

const LENGTH = 'length'
const STOP = 'stop'
const TOOL_CALLS = 'tool-calls'
const DELETED = { data: { success: true } }
const REFUSED = { error: 'Not found' }
const BALANCE = { categories: [{ label: 'Work', minutes: 60 }] }

/** A live stream's parts for one step, as the route's reader sees them. */
function streamStep(finishReason: string, parts: readonly TurnPart[]): TurnPart[] {
  return [{ type: 'start-step' }, ...parts, { type: 'finish-step', finishReason }]
}

function streamEnding(...steps: TurnPart[][]): TurnEnding {
  const tally = createTurnTally()
  for (const part of steps.flat()) tally.see(part)
  return tally.ending()
}

const said = (text: string): TurnPart => ({ type: 'text-delta', text })
const called = (toolName: string): TurnPart => ({ type: 'tool-call', toolName })
const answeredBy = (toolName: string, output: unknown): TurnPart => ({
  type: 'tool-result',
  toolName,
  output,
})
const thought: TurnPart = { type: 'reasoning-delta', text: 'Monday: Morning run moves to 7' }

describe('createTurnTally (a live stream)', () => {
  it('a turn whose last step said something is answered', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [said('Let me look.'), called('getWeekSchedule')]),
        streamStep(STOP, [said('Done.')]),
      ),
    ).toBe('answered')
  })

  it('a last step whose call has no result yet, and finished normally, is answered', () => {
    expect(streamEnding(streamStep(TOOL_CALLS, [called('proposeAction')]))).toBe('answered')
  })

  it('an empty last step failed, whatever the steps before it called', () => {
    expect(
      streamEnding(streamStep(TOOL_CALLS, [called('getGoals')]), streamStep(TOOL_CALLS, [])),
    ).toBe('failed')
  })

  it('a read, then a last step the cap cut, failed', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [said("I'll pull next week."), called('getWeekSchedule')]),
        streamStep(LENGTH, [thought, called('proposeAction')]),
      ),
    ).toBe('failed')
  })

  it('a read, then a last step that said nothing, failed', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [said("I'll pull next week."), called('getWeekSchedule')]),
        streamStep(STOP, [thought, said('  \n')]),
      ),
    ).toBe('failed')
  })

  it('a last step the cap cut mid sentence failed too: its text is not an answer', () => {
    expect(streamEnding(streamStep(LENGTH, [said('Here is the plan for Mon')]))).toBe('failed')
  })

  it('a turn with nothing at all failed', () => {
    expect(streamEnding()).toBe('failed')
  })

  it('a card drawn earlier keeps a cut turn answered', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [called('showLifeBalance'), answeredBy('showLifeBalance', BALANCE)]),
        streamStep(LENGTH, [thought]),
      ),
    ).toBe('answered')
  })

  it('a refused proposal draws no card, so the cut turn failed', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [called('proposeAction'), answeredBy('proposeAction', REFUSED)]),
        streamStep(LENGTH, [thought]),
      ),
    ).toBe('failed')
  })

  it('a calendar write keeps a cut turn charged, and Cy stopped early', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [called('deleteEvent'), answeredBy('deleteEvent', DELETED)]),
        streamStep(LENGTH, [thought]),
      ),
    ).toBe('stopped-early')
  })

  it('a write outranks a card: Cy stopped early', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [
          answeredBy('showLifeBalance', BALANCE),
          answeredBy('createEvents', { data: [] }),
        ]),
        streamStep(STOP, []),
      ),
    ).toBe('stopped-early')
  })

  it.each(['createEvent', 'createEvents', 'updateEvent', 'deleteEvent'])(
    '%s that the tool refused wrote nothing',
    (toolName) => {
      expect(
        streamEnding(
          streamStep(TOOL_CALLS, [called(toolName), answeredBy(toolName, REFUSED)]),
          streamStep(LENGTH, []),
        ),
      ).toBe('failed')
    },
  )

  it('a write tool that threw may have written, so Cy stopped early', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [
          called('updateEvent'),
          { type: 'tool-error', toolName: 'updateEvent' },
        ]),
        streamStep(LENGTH, []),
      ),
    ).toBe('stopped-early')
  })

  it.each(['createEvent', 'createEvents', 'updateEvent', 'deleteEvent'])(
    '%s that the SDK rejected before running it wrote nothing',
    (toolName) => {
      expect(
        streamEnding(
          streamStep(TOOL_CALLS, [
            { type: 'tool-call', toolName, toolCallId: 'call-1', invalid: true },
            { type: 'tool-error', toolName, toolCallId: 'call-1' },
          ]),
          streamStep(LENGTH, []),
        ),
      ).toBe('failed')
    },
  )

  it('a rejected call does not hide a later write that threw', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [
          { type: 'tool-call', toolName: 'updateEvent', toolCallId: 'call-1', invalid: true },
          { type: 'tool-error', toolName: 'updateEvent', toolCallId: 'call-1' },
          { type: 'tool-call', toolName: 'deleteEvent', toolCallId: 'call-2' },
          { type: 'tool-error', toolName: 'deleteEvent', toolCallId: 'call-2' },
        ]),
        streamStep(LENGTH, []),
      ),
    ).toBe('stopped-early')
  })

  it('a rejected call is also seen through stepsEnding', () => {
    expect(
      stepsEnding([
        {
          finishReason: TOOL_CALLS,
          content: [
            { type: 'tool-call', toolName: 'createEvents', toolCallId: 'c', invalid: true },
            { type: 'tool-error', toolName: 'createEvents', toolCallId: 'c' },
          ],
        },
        { finishReason: STOP, content: [] },
      ]),
    ).toBe('failed')
  })

  it('a read tool that threw wrote nothing', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [{ type: 'tool-error', toolName: 'getWeekSchedule' }]),
        streamStep(LENGTH, []),
      ),
    ).toBe('failed')
  })

  it('a write and a card do not change a turn whose last step said something', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [answeredBy('deleteEvent', DELETED)]),
        streamStep(STOP, [said('Deleted.')]),
      ),
    ).toBe('answered')
  })

  it('the whole stream finish counts as the last step finish', () => {
    const tally = createTurnTally()
    for (const part of streamStep(STOP, [said('Done.')])) tally.see(part)
    tally.see({ type: 'finish', finishReason: LENGTH })
    expect(tally.ending()).toBe('failed')
  })

  // The turn stopped at its step limit: every call has its answer, nothing was said.
  it.each<[string, TurnPart[]]>([
    ['calls the tools refused', [called('proposeAction'), answeredBy('proposeAction', REFUSED)]],
    ['a read that threw', [called('getGoals'), { type: 'tool-error', toolName: 'getGoals' }]],
    ['a read', [called('getWeekSchedule'), answeredBy('getWeekSchedule', { events: [] })]],
    [
      'a write the SDK rejected before running it',
      [
        { type: 'tool-call', toolName: 'updateEvent', toolCallId: 'c', invalid: true },
        { type: 'tool-error', toolName: 'updateEvent', toolCallId: 'c' },
      ],
    ],
  ])('a turn that ends on %s, with nothing shown, failed', (_, parts) => {
    const step = streamStep(TOOL_CALLS, parts)
    expect(streamEnding(step, step)).toBe('failed')
  })

  it('a call still open in the last step is answered, beside one that has its answer', () => {
    const parts = [
      { type: 'tool-call', toolName: 'proposeAction', toolCallId: 'a' },
      { type: 'tool-call', toolName: 'proposeEvent', toolCallId: 'b' },
      { type: 'tool-result', toolName: 'proposeAction', toolCallId: 'a', output: REFUSED },
    ]
    expect(streamEnding(streamStep(TOOL_CALLS, parts))).toBe('answered')
  })

  it('a call left open in an earlier step does not answer for the last one', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [{ type: 'tool-call', toolName: 'getGoals', toolCallId: 'a' }]),
        streamStep(TOOL_CALLS, [called('getHabits'), answeredBy('getHabits', REFUSED)]),
      ),
    ).toBe('failed')
  })

  it.each([
    ['in the last step', true],
    ['in an earlier step', false],
  ])('text said %s keeps a turn that ends on refused calls answered', (_, sameStep) => {
    const calls = [called('proposeAction'), answeredBy('proposeAction', REFUSED)]
    const text = said('Let me look.')
    const steps = sameStep
      ? [streamStep(TOOL_CALLS, [text, ...calls])]
      : [
          streamStep(TOOL_CALLS, [text, called('getGoals'), answeredBy('getGoals', {})]),
          streamStep(TOOL_CALLS, calls),
        ]
    expect(streamEnding(...steps)).toBe('answered')
  })

  it('a card drawn earlier keeps a turn that ends on refused calls answered', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [called('showLifeBalance'), answeredBy('showLifeBalance', BALANCE)]),
        streamStep(TOOL_CALLS, [called('proposeAction'), answeredBy('proposeAction', REFUSED)]),
      ),
    ).toBe('answered')
  })

  it.each<[string, TurnPart]>([
    ['wrote', answeredBy('deleteEvent', DELETED)],
    ['threw, so it may have written', { type: 'tool-error', toolName: 'deleteEvent' }],
  ])('a write that %s, then refused calls: Cy stopped early', (_, outcome) => {
    const wrote = streamStep(TOOL_CALLS, [called('deleteEvent'), outcome])
    const refused = [called('getGoals'), answeredBy('getGoals', REFUSED)]
    expect(streamEnding(wrote, streamStep(TOOL_CALLS, refused))).toBe('stopped-early')
    expect(streamEnding(wrote)).toBe('stopped-early')
  })

  it('a card in the last step is the answer, a write before it included', () => {
    expect(
      streamEnding(
        streamStep(TOOL_CALLS, [called('deleteEvent'), answeredBy('deleteEvent', DELETED)]),
        streamStep(TOOL_CALLS, [called('showLifeBalance'), answeredBy('showLifeBalance', BALANCE)]),
      ),
    ).toBe('answered')
  })

  it('ignores a part whose text is not a string', () => {
    expect(streamEnding(streamStep(STOP, [{ type: 'text-delta', text: 42 }]))).toBe('failed')
  })
})

describe('stepsEnding (a finished turn)', () => {
  it('reads the same ending from the steps the SDK hands onEnd', () => {
    const read = {
      finishReason: TOOL_CALLS,
      content: [
        { type: 'text', text: "I'll pull next week." },
        { type: 'tool-call', toolName: 'getWeekSchedule' },
        { type: 'tool-result', toolName: 'getWeekSchedule', output: { events: [] } },
      ],
    }
    const capped = {
      finishReason: LENGTH,
      content: [
        { type: 'reasoning', text: 'Monday' },
        { type: 'tool-call', toolName: 'proposeAction' },
      ],
    }
    const answered = { finishReason: STOP, content: [{ type: 'text', text: 'Done.' }] }
    expect(stepsEnding([read, capped])).toBe('failed')
    expect(stepsEnding([read, answered])).toBe('answered')
    expect(stepsEnding([])).toBe('failed')
  })

  it('a write in an earlier step keeps the cut turn charged', () => {
    const wrote = {
      finishReason: TOOL_CALLS,
      content: [{ type: 'tool-result', toolName: 'deleteEvent', output: DELETED }],
    }
    expect(stepsEnding([wrote, { finishReason: LENGTH, content: [] }])).toBe('stopped-early')
  })
})

describe('the stopped-early note', () => {
  it('is plain text from our own code', () => {
    expect(STOPPED_EARLY_NOTE).toBe('Cy stopped early.')
    expect(STOPPED_EARLY_METADATA).toEqual({ stoppedEarly: true })
  })

  it.each([
    [{ metadata: { stoppedEarly: true } }, true],
    [{ metadata: { stoppedEarly: 'yes' } }, false],
    [{ metadata: { cutOff: true } }, false],
    [{ metadata: null }, false],
    [{ metadata: 'stoppedEarly' }, false],
    [{}, false],
  ])('isStoppedEarlyMessage(%j) is %s', (message, expected) => {
    expect(isStoppedEarlyMessage(message)).toBe(expected)
  })
})
