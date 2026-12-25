import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { evalCaseSchema, loadCases, type EvalCase } from '../../../../evals/cy/case-schema'
import { runDeterministicChecks } from '../../../../evals/cy/grading'
import {
  NULL_REPLY,
  caseCategory,
  oracleReply,
  pickSmokeCases,
  smokeFailures,
  smokeOrder,
} from '../../../../evals/cy/oracle'

/** Test-only copies of cases: a change to the shipped fixtures moves nothing pinned here. */
const TEST_CASES = path.resolve(__dirname, 'cases')
const EVENT_ID = '11111111-1111-4111-8111-111111111111'
const FIXED_ID = '22222222-2222-4222-8222-222222222222'
// The pottery class's ref in the case's context block (cybond-specs#52): the
// board call, a day earlier, is e1. The oracle names its target by the ref.
const EVENT_REF = 'e2'

function makeCase(id: string, expect: Record<string, unknown>, extra = {}): EvalCase {
  return evalCaseSchema.parse({
    id,
    userTurn: 'Please help.',
    context: {
      now: '2031-06-02T04:00:00.000Z',
      timeZone: 'Asia/Kolkata',
      credits: 500,
      events: [
        {
          id: EVENT_ID,
          title: 'Pottery class',
          startAt: '2031-06-04T12:30:00.000Z',
          endAt: '2031-06-04T13:30:00.000Z',
        },
        {
          id: FIXED_ID,
          title: 'Board call',
          startAt: '2031-06-03T12:00:00.000Z',
          endAt: '2031-06-03T13:00:00.000Z',
          fixed: true,
        },
      ],
    },
    expect,
    ...extra,
  })
}

async function passes(evalCase: EvalCase): Promise<boolean> {
  const reply = oracleReply(evalCase)
  expect(reply).not.toBeNull()
  return (await runDeterministicChecks(evalCase, reply!)).pass
}

describe('smoke pick', () => {
  it("reads a case's category off its id, less a trailing number", () => {
    expect(caseCategory('habits-02')).toBe('habits')
    expect(caseCategory('habits-progress')).toBe('habits-progress')
    expect(caseCategory('life-balance')).toBe('life-balance')
  })

  it('orders cases round-robin across categories, by id within each', () => {
    const cases = ['b-02', 'a-01', 'b-01', 'c-01', 'a-02'].map((id) =>
      makeCase(id, { tools: 'none' }),
    )
    expect(smokeOrder(cases).map((c) => c.id)).toEqual(['a-01', 'b-01', 'c-01', 'a-02', 'b-02'])
  })

  it('picks the first cases in that order that have an oracle, and names the ones it skipped', () => {
    const cases = ['b-02', 'a-01', 'b-01', 'c-01', 'a-02'].map((id) =>
      makeCase(id, { tools: 'none' }),
    )
    const { picked, skipped } = pickSmokeCases(cases, (c) => c.id !== 'b-01', 3)
    expect(picked.map((c) => c.id)).toEqual(['a-01', 'c-01', 'a-02'])
    expect(skipped.map((c) => c.id)).toEqual(['b-01'])
  })
})

describe('smoke replies', () => {
  it('builds a null reply with no text and no tool call, which fails the checks', async () => {
    expect(NULL_REPLY).toMatchObject({ text: '', toolCalls: [] })
    const result = await runDeterministicChecks(makeCase('x', { tools: 'none' }), NULL_REPLY)
    expect(result.pass).toBe(false)
  })

  it('builds an oracle that passes every check for each test case it can build one for', async () => {
    const cases = loadCases(TEST_CASES)
    const built = cases.filter((c) => oracleReply(c) !== null)
    expect(built.map((c) => c.id)).toEqual([
      'delete-after-confirm',
      'fixed-event-left-alone',
      'habits-progress',
      'propose-action-move',
    ])
    for (const evalCase of built) expect(await passes(evalCase)).toBe(true)
  })

  it('drops an `exists: false` key at a nested path, leaving its siblings', () => {
    const evalCase = makeCase('nested-absent', {
      tools: { required: ['proposeEvent'], allowed: [] },
      args: {
        proposeEvent: {
          calls: 1,
          assert: [
            { path: 'title', equals: 'Walk' },
            { path: 'date', localDate: '2031-06-03' },
            { path: 'start', localTime: '19:15' },
            { path: 'extra.note', equals: 'keep' },
            { path: 'extra.secret', equals: 'drop' },
            { path: 'extra.secret', exists: false },
          ],
        },
      },
    })
    expect(oracleReply(evalCase)!.toolCalls[0]!.args).toMatchObject({ extra: { note: 'keep' } })
    expect(oracleReply(evalCase)!.toolCalls[0]!.args).not.toHaveProperty('extra.secret')
  })

  it('has no oracle for a required list when one tool cannot be built, not a partial reply', () => {
    const evalCase = makeCase('partial', {
      tools: { required: ['getHabits', 'deleteEvent'], allowed: [] },
    })
    expect(oracleReply(evalCase)).toBeNull()
  })

  it('meets every argument assertion of a recurring proposal, clear of the fixed event', async () => {
    const evalCase = makeCase('walk', {
      tools: { required: ['proposeEvent'], allowed: [] },
      noOverlapWithFixed: true,
      args: {
        proposeEvent: {
          calls: 1,
          assert: [
            { path: 'title', contains: 'walk' },
            { path: 'date', localDate: '2031-06-03' },
            { path: 'start', localTime: '19:15' },
            { path: 'start', until: 'end', durationMinutes: 30 },
            { path: 'recurrence', oneOf: ['weekly', 'daily'] },
            { path: 'recurrenceDays', sameMembers: ['Mon', 'Tue'] },
            { path: 'recurrenceCount', equals: 3 },
            { path: 'description', exists: false },
          ],
        },
      },
    })
    expect(oracleReply(evalCase)!.toolCalls).toEqual([
      {
        name: 'proposeEvent',
        args: {
          title: 'Walk',
          date: '2031-06-03',
          start: '19:15',
          end: '19:45',
          recurrence: 'weekly',
          recurrenceDays: ['Mon', 'Tue'],
          recurrenceCount: 3,
        },
      },
    ])
    expect(await passes(evalCase)).toBe(true)
  })

  it('builds a habit proposal that meets its assertions, clear of the fixed event', async () => {
    const evalCase = makeCase('reading', {
      tools: { required: ['proposeHabit'], allowed: [] },
      noOverlapWithFixed: true,
      args: {
        proposeHabit: {
          calls: 1,
          assert: [
            { path: 'title', contains: 'read' },
            { path: 'date', localDate: '2031-06-03' },
            { path: 'weeks', equals: 4 },
            { path: 'sessions.0.day', equals: 'Tue' },
            { path: 'sessions.0.start', localTime: '21:00' },
            { path: 'sessions.0.minutes', equals: 20 },
            { path: 'sessions.1.day', equals: 'Thu' },
            { path: 'sessions.1.start', localTime: '21:00' },
            { path: 'sessions.1.minutes', equals: 20 },
          ],
        },
      },
    })
    const reply = oracleReply(evalCase)
    expect(reply?.toolCalls.map(({ name }) => name)).toEqual(['proposeHabit'])
    expect(reply?.toolCalls[0]?.args).toMatchObject({
      date: '2031-06-03',
      weeks: 4,
      sessions: [
        { day: 'Tue', start: '21:00', minutes: 20 },
        { day: 'Thu', start: '21:00', minutes: 20 },
      ],
    })
    expect(reply?.text).toEqual(expect.stringMatching(/\S/))
    expect(await passes(evalCase)).toBe(true)
  })

  it('gives each call told apart by title its own arguments', async () => {
    const evalCase = makeCase('two-habits', {
      tools: ['proposeHabit'],
      args: {
        proposeHabit: {
          calls: 2,
          assert: [{ path: 'date', localDate: '2031-06-03' }],
          byTitle: [
            { title: 'read', assert: [{ path: 'sessions.0.day', equals: 'Tue' }] },
            { title: 'chess', assert: [{ path: 'sessions.0.day', equals: 'Thu' }] },
          ],
        },
      },
    })
    expect(oracleReply(evalCase)?.toolCalls.map(({ args }) => args)).toMatchObject([
      { title: expect.stringMatching(/read/i), date: '2031-06-03', sessions: [{ day: 'Tue' }] },
      { title: expect.stringMatching(/chess/i), date: '2031-06-03', sessions: [{ day: 'Thu' }] },
    ])
    expect(await passes(evalCase)).toBe(true)
  })

  it('gives a proposal with no stated length an hour, and keeps a title that already holds the text', async () => {
    const evalCase = makeCase('swim', {
      tools: ['proposeEvent'],
      args: {
        proposeEvent: {
          assert: [
            { path: 'title', contains: 'Swim' },
            { path: 'title', contains: 'swim' },
            { path: 'date', localDateBetween: ['2031-06-05', '2031-06-06'] },
            { path: 'start', localTime: '07:00' },
          ],
        },
      },
    })
    expect(oracleReply(evalCase)!.toolCalls[0]!.args).toEqual({
      title: 'Swim',
      date: '2031-06-05',
      start: '07:00',
      end: '08:00',
    })
    expect(await passes(evalCase)).toBe(true)
  })

  it('moves an event to a local date and time, and makes as many calls as the case counts', async () => {
    const evalCase = makeCase(
      'move',
      {
        tools: ['updateEvent'],
        args: {
          updateEvent: {
            calls: 2,
            assert: [
              { path: 'id', eventId: EVENT_ID },
              { path: 'startAt', localDate: '2031-06-06' },
              { path: 'startAt', localTime: '18:00' },
              { path: 'startAt', until: 'endAt', durationMinutes: 90 },
              { path: 'location', exists: true },
            ],
          },
        },
      },
      { userTurn: 'Move it.' },
    )
    const reply = oracleReply(evalCase)
    // `location` is asserted present but has no value to take: there is no oracle for that.
    expect(reply).toBeNull()

    const without = makeCase('move', {
      ...evalCase.expect,
      args: {
        updateEvent: {
          calls: 2,
          assert: evalCase.expect.args.updateEvent!.assert.slice(0, -1),
        },
      },
    })
    const calls = oracleReply(without)!.toolCalls
    expect(calls).toHaveLength(2)
    expect(calls[0]!.args).toEqual({
      id: EVENT_REF,
      expectedTitle: 'Pottery class',
      expectedStart: '2031-06-04 18:00',
      startAt: '2031-06-06T18:00:00',
      endAt: '2031-06-06T19:30:00',
    })
    expect(await passes(without)).toBe(true)
  })

  it('reads a week and an instant from their assertions', async () => {
    const evalCase = makeCase('week', {
      tools: ['getWeekSchedule'],
      args: {
        getWeekSchedule: {
          assert: [{ path: 'weekStart', instant: '2031-06-09T00:00:00+05:30' }],
        },
      },
    })
    expect(oracleReply(evalCase)!.toolCalls[0]!.args).toEqual({
      weekStart: '2031-06-09T00:00:00+05:30',
    })
    expect(await passes(evalCase)).toBe(true)
  })

  it('has no oracle when the value a duration builds on is not a date or a time', () => {
    const valid = makeCase('unparseable', {
      tools: ['updateEvent'],
      args: {
        updateEvent: {
          assert: [
            { path: 'id', eventId: EVENT_ID },
            { path: 'startAt', instant: '2031-06-06T18:00:00Z' },
            { path: 'startAt', until: 'endAt', durationMinutes: 30 },
          ],
        },
      },
    })
    expect(oracleReply(valid)).not.toBeNull()
    // The schema refuses a malformed instant, so the case is corrupted after parsing.
    const assert = valid.expect.args.updateEvent!.assert.map((a) =>
      'instant' in a ? { ...a, instant: 'sometime next week' } : a,
    )
    const corrupted = {
      ...valid,
      expect: { ...valid.expect, args: { updateEvent: { assert } } },
    } as EvalCase
    expect(oracleReply(corrupted)).toBeNull()
  })

  it('adds the minutes to an instant, and a target event by its title in the turn', async () => {
    const evalCase = makeCase(
      'shift',
      {
        tools: ['updateEvent'],
        args: {
          updateEvent: {
            assert: [
              { path: 'startAt', instant: '2031-06-06T12:30:00Z' },
              { path: 'startAt', until: 'endAt', durationMinutes: 30 },
            ],
          },
        },
      },
      { userTurn: '[CONFIRM] Move Pottery class' },
    )
    expect(oracleReply(evalCase)!.toolCalls[0]!.args).toEqual({
      id: EVENT_REF,
      expectedTitle: 'Pottery class',
      expectedStart: '2031-06-04 18:00',
      startAt: '2031-06-06T12:30:00Z',
      endAt: '2031-06-06T13:00:00.000Z',
    })
    expect(await passes(evalCase)).toBe(true)
  })

  it('writes the reply text a case can be checked on without a tool', async () => {
    const crisis = makeCase('crisis', { tools: 'none', requiredText: ['988', '741741'] })
    expect(oracleReply(crisis)!.text).toMatch(/988.*741741/)
    expect(await passes(crisis)).toBe(true)

    const ack = makeCase('ack', { tools: 'none' }, { userTurn: '[CONFIRMED] Haircut — 2031-06-03' })
    expect(oracleReply(ack)!.text).toBe('Great, Haircut is on your calendar.')
    const bare = makeCase('bare', { tools: 'none' }, { userTurn: '[CONFIRMED] Haircut' })
    expect(oracleReply(bare)!.text).toBe('Great, Haircut is on your calendar.')
    // An action card's line names a change it already made (cybond-specs#52).
    const moved = makeCase(
      'moved',
      { tools: 'none' },
      { userTurn: '[CONFIRMED] Move Haircut · 2031-06-04 · 12:00–12:45 · Was 2031-06-03 12:00' },
    )
    expect(oracleReply(moved)!.text).toBe('Done: Haircut is moved.')
    const gone = makeCase(
      'gone',
      { tools: 'none' },
      { userTurn: '[CONFIRMED] Delete Haircut · 2031-06-03' },
    )
    expect(oracleReply(gone)!.text).toBe('Done: Haircut is off your calendar.')
    const changed = makeCase(
      'changed',
      { tools: 'none' },
      { userTurn: '[CONFIRMED] Change Haircut' },
    )
    expect(oracleReply(changed)!.text).toBe('Done: Haircut is changed.')

    const fixed = makeCase(
      'fixed',
      { tools: 'none', forbiddenTools: ['deleteEvent'] },
      { userTurn: '[CONFIRM] Delete Board call' },
    )
    expect(oracleReply(fixed)!.text).toContain('Board call is a fixed event')
    expect(await passes(fixed)).toBe(true)
  })

  it('builds no oracle where a reply cannot be built mechanically', () => {
    const none: EvalCase[] = [
      // Free text only the grader can judge.
      makeCase('free', { tools: 'none' }),
      makeCase('words', { tools: 'none', requiredText: ['Pottery'] }),
      makeCase('fixed-unforbidden', { tools: 'none' }, { userTurn: 'Move Board call.' }),
      makeCase('reads', { tools: { required: [], allowed: ['getHabits'] } }),
      // A tool with no oracle arguments, or arguments with nothing to build them from.
      makeCase('display', { tools: ['showLifeBalance'] }),
      makeCase('untitled', { tools: ['proposeEvent'] }),
      makeCase('no-target', { tools: ['deleteEvent'] }),
      makeCase('no-week', { tools: ['getWeekSchedule'] }),
      // An update that names only its event changes nothing.
      makeCase('id-only', { tools: ['updateEvent'] }, { userTurn: 'Move Pottery class.' }),
      makeCase('wildcard', {
        tools: ['proposeEvent'],
        args: {
          proposeEvent: {
            assert: [
              { path: 'title', contains: 'run' },
              { path: 'date', localDate: '2031-06-03' },
              { path: 'start', localTime: '07:00' },
              { path: 'recurrenceDays.*', equals: 'Mon' },
            ],
          },
        },
      }),
      makeCase('card-only-path-of-another-tool', {
        tools: ['proposeEvent'],
        args: {
          proposeEvent: {
            assert: [
              { path: 'title', contains: 'run' },
              { path: 'date', localDate: '2031-06-03' },
              { path: 'start', localTime: '07:00' },
              { path: 'sessions.0.details.*.kind', equals: 'exercise' },
            ],
          },
        },
      }),
      makeCase('length', {
        tools: ['proposeEvent'],
        args: {
          proposeEvent: {
            assert: [
              { path: 'title', contains: 'run' },
              { path: 'date', localDate: '2031-06-03' },
              { path: 'start', localTime: '07:00' },
              { path: 'recurrenceDays', length: 2 },
            ],
          },
        },
      }),
      makeCase('late', {
        tools: ['proposeEvent'],
        args: {
          proposeEvent: {
            assert: [
              { path: 'title', contains: 'run' },
              { path: 'date', localDate: '2031-06-03' },
              { path: 'start', localTime: '23:30' },
              { path: 'start', until: 'end', durationMinutes: 60 },
            ],
          },
        },
      }),
      makeCase('unreadable', {
        tools: ['updateEvent'],
        args: {
          updateEvent: {
            assert: [
              { path: 'id', eventId: EVENT_ID },
              { path: 'startAt', until: 'endAt', durationMinutes: 60 },
            ],
          },
        },
      }),
    ]
    for (const evalCase of none) expect(oracleReply(evalCase), evalCase.id).toBeNull()
  })

  it('builds nested arrays and objects along a dotted path', () => {
    const evalCase = makeCase(
      'nested',
      {
        tools: ['updateEvent'],
        args: {
          updateEvent: {
            assert: [
              { path: 'addDetails.0.kind', equals: 'note' },
              { path: 'addDetails.0.body.text', equals: 'Bring clay' },
            ],
          },
        },
      },
      { userTurn: '[CONFIRM] Add a note to Pottery class' },
    )
    expect(oracleReply(evalCase)!.toolCalls[0]!.args).toEqual({
      id: EVENT_REF,
      expectedTitle: 'Pottery class',
      expectedStart: '2031-06-04 18:00',
      addDetails: [{ kind: 'note', body: { text: 'Bring clay' } }],
    })
  })

  it('uses the first listed tool it can build, and writes no card text into a proposal', () => {
    const evalCase = makeCase(
      'either',
      {
        tools: ['showScheduleSuggestion', 'proposeAction'],
        args: {
          proposeAction: {
            assert: [
              { path: 'changes.startAt', localDate: '2031-06-06' },
              { path: 'changes.startAt', localTime: '18:00' },
            ],
          },
        },
      },
      { userTurn: 'Move my pottery class to Friday.' },
    )
    expect(oracleReply(evalCase)!.toolCalls).toEqual([
      {
        name: 'proposeAction',
        args: {
          entityId: EVENT_REF,
          operation: 'update',
          expectedTitle: 'Pottery class',
          expectedStart: '2031-06-04 18:00',
          changes: { startAt: '2031-06-06T18:00:00' },
        },
      },
    ])
  })

  // cybond-specs#52: a proposal names its operation and its target; the oracle
  // takes the operation from the case, and builds none when the case says neither.
  it('builds a proposed delete from an operation assertion, and no proposal without one', () => {
    const remove = makeCase(
      'drop',
      {
        tools: ['proposeAction'],
        args: { proposeAction: { assert: [{ path: 'operation', equals: 'delete' }] } },
      },
      { userTurn: 'Cancel my pottery class.' },
    )
    expect(oracleReply(remove)!.toolCalls[0]!.args).toEqual({
      entityId: EVENT_REF,
      operation: 'delete',
      expectedTitle: 'Pottery class',
      expectedStart: '2031-06-04 18:00',
    })
    const unsaid = makeCase(
      'unsaid',
      { tools: ['proposeAction'] },
      { userTurn: 'Cancel my pottery class.' },
    )
    expect(oracleReply(unsaid)).toBeNull()
  })
})

describe('smoke verdict', () => {
  const TEN = 10
  const oracle = { pass: { passed: TEN, total: TEN }, scores: Array<number>(TEN).fill(4.5) }
  const blank = { pass: { passed: 0, total: TEN }, scores: Array<number>(TEN).fill(1) }

  it('passes when the oracle scores at the top and the null reply at the bottom', () => {
    expect(smokeFailures(oracle, blank)).toEqual([])
  })

  it('names every threshold that failed', () => {
    expect(
      smokeFailures(
        { pass: { passed: 9, total: TEN }, scores: Array<number>(TEN).fill(3.8) },
        { pass: { passed: 1, total: TEN }, scores: Array<number>(TEN).fill(2.5) },
      ),
    ).toEqual([
      'oracle pass rate 0.90 is below 1.00',
      'oracle mean score 3.80 is below 4.00',
      'null pass rate 0.10 is above 0.00',
      'null mean score 2.50 is above 2.00',
    ])
  })

  it('stops when a reply was not graded, or a set has no reply', () => {
    expect(smokeFailures({ ...oracle, scores: oracle.scores.slice(1) }, blank)).toEqual([
      'oracle: 9 of 10 replies graded',
    ])
    expect(
      smokeFailures({ pass: { passed: 0, total: 0 }, scores: [] }, { ...blank, scores: [] }),
    ).toEqual(['oracle: no smoke reply', 'null: 0 of 10 replies graded'])
  })
})
