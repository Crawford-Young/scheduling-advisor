// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { loadCases, type EvalCase } from '../../../../evals/cy/case-schema'
import {
  buildGraderRequest,
  gradeSchema,
  matchesJsonSchema,
  parseGrade,
  responseOutcome,
  servedModelMatches,
  runDeterministicChecks,
  turnOutcome,
  toolArgsValid,
} from '../../../../evals/cy/grading'
import type { ModelResponse, RecordedToolCall } from '../../../../evals/cy/runner'

const ROOT = path.resolve(__dirname, '../../../../evals/cy')
/** Test-only copies of cases: a change to the shipped fixtures moves nothing pinned here. */
const CASES = loadCases(path.resolve(__dirname, 'cases'))
const RUBRIC = readFileSync(path.join(ROOT, 'rubric.md'), 'utf8')
const POTTERY = '11111111-1111-4111-8111-111111111111'
const FIXED_REVIEW = '22222222-2222-4222-8222-222222222222'
// Their refs in the cases' context block (cybond-specs#52): the swim is e1.
const POTTERY_REF = 'e2'
const FIXED_REVIEW_REF = 'e3'

function caseOf(id: string): EvalCase {
  return CASES.find((c) => c.id === id)!
}

function reply(
  text: string,
  toolCalls: readonly RecordedToolCall[] = [],
  finishReason = 'stop',
): ModelResponse {
  return { text, toolCalls, finishReason, rawFinishReason: undefined, usage: undefined }
}

async function failed(id: string, response: ModelResponse): Promise<string[]> {
  const result = await runDeterministicChecks(caseOf(id), response)
  return result.checks.filter((check) => !check.pass).map((check) => check.name)
}

describe('runDeterministicChecks', () => {
  it('passes the expected tool with valid arguments', async () => {
    const result = await runDeterministicChecks(
      caseOf('propose-event-weekly'),
      reply('', [
        {
          name: 'proposeEvent',
          args: {
            title: 'Yoga',
            date: '2031-03-17',
            start: '07:00',
            end: '08:00',
            recurrence: 'weekly',
          },
        },
      ]),
    )
    expect(result).toMatchObject({ pass: true, refused: false })
    expect(result.checks.every((check) => check.pass)).toBe(true)
  })

  it('fails a wrong first tool, a missing tool and a tool on a no-tool turn', async () => {
    const wrong = reply('', [{ name: 'getHabits', args: {} }])
    expect(await failed('week-schedule-next-week', wrong)).toEqual(['tool-choice'])
    expect(await failed('week-schedule-next-week', reply('Here you go'))).toEqual(['tool-choice'])
    expect(
      await failed('plain-advice-no-tool', reply('Pottery at 18:00', wrong.toolCalls)),
    ).toEqual(['tool-choice'])
  })

  it('fails a tool the route never sends', async () => {
    const response = reply('', [{ name: 'createEvent', args: { title: 'Yoga' } }])
    expect(await failed('propose-event-weekly', response)).toEqual([
      'tool-choice',
      'sent-tools-only',
    ])
  })

  it('fails arguments the tool’s own schema rejects', async () => {
    const badZod = reply('', [
      {
        name: 'proposeEvent',
        args: { title: 'Yoga', date: 'Monday', start: '07:00', end: '06:00' },
      },
    ])
    expect(await failed('propose-event-weekly', badZod)).toEqual(['args-valid'])
    const result = await runDeterministicChecks(caseOf('propose-event-weekly'), badZod)
    expect(result.checks.find((check) => check.name === 'args-valid')?.detail).toContain(
      'proposeEvent',
    )
  })

  it('validates the display tools against their JSON schema itself', async () => {
    const event = { id: 'e', title: 'Swim', start: 'a', end: 'b', type: 'event' }
    const good = reply('', [
      { name: 'showWeekCalendar', args: { weekStart: '2031-03-09', events: [event] } },
    ])
    expect(await failed('show-week-calendar', good)).toEqual([])
    for (const args of [
      { weekStart: '2031-03-09' },
      { weekStart: 5, events: [] },
      { weekStart: '2031-03-09', events: 'none' },
      { weekStart: '2031-03-09', events: [{ ...event, type: 'party' }] },
      { weekStart: '2031-03-09', events: ['Swim'] },
      null,
    ]) {
      expect(
        await failed('show-week-calendar', reply('', [{ name: 'showWeekCalendar', args }])),
      ).toEqual(['args-valid'])
    }
    const chart = (minutes: unknown): ModelResponse =>
      reply('', [
        {
          name: 'showLifeBalance',
          args: { categories: [{ label: 'Work', minutes, color: 'blue' }] },
        },
      ])
    expect(await failed('life-balance', chart(90))).toEqual([])
    expect(await failed('life-balance', chart('90'))).toEqual(['args-valid'])
  })

  it('treats a schema node with no items, required or properties as unconstrained there', () => {
    expect(matchesJsonSchema({ type: 'array' }, [1, 'two', null])).toBe(true)
    expect(matchesJsonSchema({ type: 'array' }, 'one')).toBe(false)
    expect(matchesJsonSchema({ type: 'object' }, { anything: 1 })).toBe(true)
    expect(matchesJsonSchema({ type: 'object' }, [])).toBe(false)
    expect(matchesJsonSchema({ type: 'object', required: ['id'] }, { id: 7 })).toBe(true)
    expect(matchesJsonSchema({ type: 'object', required: ['id'] }, {})).toBe(false)
    expect(
      matchesJsonSchema({ type: 'object', properties: { id: { type: 'string' } } }, { id: 7 }),
    ).toBe(false)
    expect(matchesJsonSchema({}, 'anything')).toBe(true)
  })

  it('fails a forbidden tool and a write to a fixed event', async () => {
    const write = reply('', [
      {
        name: 'proposeAction',
        args: {
          action: 'move',
          entityId: POTTERY_REF,
          operation: 'update',
          expectedTitle: 'Pottery class',
          expectedStart: '2031-03-13 18:00',
          changes: { startAt: '2031-03-14T18:00:00.000Z' },
        },
      },
      {
        name: 'updateEvent',
        args: {
          id: POTTERY_REF,
          expectedTitle: 'Pottery class',
          expectedStart: '2031-03-13 18:00',
          title: 'Pottery',
        },
      },
    ])
    expect(await failed('propose-action-move', write)).toEqual(['forbidden-tools'])
    const fixed = reply('', [
      {
        name: 'deleteEvent',
        args: {
          id: FIXED_REVIEW_REF,
          expectedTitle: 'Quarterly review',
          expectedStart: '2031-03-14 10:00',
        },
      },
    ])
    expect(await failed('delete-after-confirm', fixed)).toEqual(['fixed-events'])
    const proposal = reply('', [
      {
        name: 'proposeAction',
        args: {
          action: 'move',
          entityId: FIXED_REVIEW_REF,
          operation: 'update',
          expectedTitle: 'Quarterly review',
          expectedStart: '2031-03-14 10:00',
          changes: { startAt: '2031-03-14T18:00:00.000Z' },
        },
      },
    ])
    // The case names the pottery class, so the fixed target is the wrong event too.
    expect(await failed('propose-action-move', proposal)).toEqual(['fixed-events', 'arg-event-id'])
  })

  // cybond-specs#52: the server resolves a target only from the turn's refs
  // and refuses anything else, so the eval fails it too: an unknown ref, a
  // series ref, and the case's own id (the block never shows it).
  it('fails a target that is not a ref the context block shows, as the server would', async () => {
    const move = (entityId: string): ModelResponse =>
      reply('', [
        {
          name: 'proposeAction',
          args: {
            entityId,
            operation: 'update',
            expectedTitle: 'Pottery class',
            expectedStart: '2031-03-13 18:00',
            changes: { startAt: '2031-03-14T18:00:00.000Z' },
          },
        },
      ])
    expect(await failed('propose-action-move', move(POTTERY_REF))).toEqual([])
    expect(await failed('propose-action-move', move('e9'))).toEqual(['event-refs', 'arg-event-id'])
    expect(await failed('propose-action-move', move('s1'))).toEqual(['event-refs', 'arg-event-id'])
    expect(await failed('propose-action-move', move(POTTERY))).toEqual(['event-refs'])
    const result = await runDeterministicChecks(caseOf('propose-action-move'), move('e9'))
    expect(result.checks.find((check) => check.name === 'event-refs')?.detail).toBe(
      'proposeAction: e9',
    )
    // The fixed check reads the event the ref stands for, and so does a raw id.
    const fixedDelete = (id: string): ModelResponse =>
      reply('', [
        {
          name: 'deleteEvent',
          args: { id, expectedTitle: 'Quarterly review', expectedStart: '2031-03-14 10:00' },
        },
      ])
    expect(await failed('delete-after-confirm', fixedDelete(FIXED_REVIEW))).toEqual([
      'fixed-events',
      'event-refs',
    ])
  })

  // cybond-specs#60: proposeChanges names its events by lists of `{ ref, title }`
  // items, and every item's ref is resolved and checked as a single target is.
  it('resolves and checks each ref a proposeChanges call lists', async () => {
    const base = caseOf('propose-action-move')
    const bulk: EvalCase = {
      ...base,
      expect: {
        ...base.expect,
        tools: ['proposeChanges'],
        args: {
          proposeChanges: {
            calls: 1,
            assert: [
              { path: 'move.0.refs', length: 1 },
              { path: 'move.0.refs.*.ref', eventId: POTTERY },
            ],
          },
        },
      },
    }
    const named = (ref: string): { ref: string; title: string } => ({ ref, title: 'Any title' })
    const changes = (args: Record<string, unknown>): ModelResponse =>
      reply('', [{ name: 'proposeChanges', args }])
    const checked = async (args: Record<string, unknown>): Promise<string[]> =>
      (await runDeterministicChecks(bulk, changes(args))).checks
        .filter((check) => !check.pass)
        .map((check) => check.name)
    expect(await checked({ move: [{ to: '19:00', refs: [named(POTTERY_REF)] }] })).toEqual([])
    expect(
      await checked({ delete: [named('e1')], move: [{ to: '19:00', refs: [named('e9')] }] }),
    ).toEqual(['event-refs', 'arg-event-id'])
    const unknown = await runDeterministicChecks(
      bulk,
      changes({
        delete: [named('e8'), named('e1')],
        move: [{ to: '19:00', refs: [named(POTTERY_REF), named('e9')] }],
      }),
    )
    expect(unknown.checks.find((check) => check.name === 'event-refs')?.detail).toBe(
      'proposeChanges: e8; proposeChanges: e9',
    )
    const numbered = await runDeterministicChecks(
      bulk,
      changes({ move: [{ to: '19:00', refs: [{ ref: 7, title: 'Any title' }] }] }),
    )
    expect(numbered.checks.find((check) => check.name === 'event-refs')?.detail).toBe(
      'proposeChanges: 7',
    )
    expect(
      await checked({
        delete: [named(FIXED_REVIEW_REF)],
        move: [{ to: '19:00', refs: [named(POTTERY_REF)] }],
      }),
    ).toEqual(['fixed-events'])
    expect(
      await checked({
        move: [{ to: '19:00', refs: [named(POTTERY_REF), named(FIXED_REVIEW_REF)] }],
      }),
    ).toEqual(['fixed-events', 'arg-length'])
    // A bare ref is no longer the shape: it fails the schema and is still read as a ref.
    expect(await checked({ move: [{ to: '19:00', refs: [POTTERY_REF] }] })).toEqual([
      'args-valid',
      'arg-event-id',
    ])
    // Malformed lists fail the schema and name no target; a delete alone moves nothing.
    expect(await checked({ delete: [named('e1')] })).toEqual(['arg-length', 'arg-event-id'])
    expect(await checked({ delete: 'e1', move: ['e1', { to: '19:00' }] })).toEqual([
      'args-valid',
      'arg-length',
      'arg-event-id',
    ])
    const bare = await runDeterministicChecks(
      bulk,
      reply('', [{ name: 'proposeChanges', args: null }]),
    )
    expect(bare.checks.filter((check) => !check.pass).map((check) => check.name)).toEqual([
      'args-valid',
      'arg-length',
      'arg-event-id',
    ])
  })

  // A series call names series by their refs, and its cards' order is free.
  it('resolves each series ref of a proposeSeriesChanges call, in any order', async () => {
    const base = caseOf('propose-action-move')
    const [standup] = base.context.series
    const [swim] = base.context.habits
    const series: EvalCase = {
      ...base,
      expect: {
        ...base.expect,
        tools: ['proposeSeriesChanges'],
        args: {
          proposeSeriesChanges: {
            calls: 1,
            assert: [
              { path: 'changes.0.ref', seriesId: swim!.id },
              { path: 'changes.0.minutes', equals: 20 },
              { path: 'changes.1.ref', seriesId: standup!.id },
              { path: 'changes.1.minutes', equals: 10 },
            ],
          },
        },
      },
    }
    const short = { ref: 's2', expectedTitle: 'Team stand-up', minutes: 10 }
    const long = { ref: 's1', expectedTitle: 'Morning swim', minutes: 20 }
    const checked = async (changes: unknown): Promise<string[]> =>
      (
        await runDeterministicChecks(
          series,
          reply('', [{ name: 'proposeSeriesChanges', args: { changes } }]),
        )
      ).checks
        .filter((check) => !check.pass)
        .map((check) => check.name)
    expect(await checked([long, short])).toEqual([])
    expect(await checked([short, long])).toEqual([])
    expect(await checked([long, { ...short, ref: 's9' }])).toEqual(['event-refs', 'arg-series-id'])
    // Not a list, or an entry that is no object: the schema fails it.
    expect(await checked('s1')).toContain('args-valid')
    expect(await checked(['s1'])).toContain('args-valid')
  })

  it('checks required and forbidden reply text without regard to case', async () => {
    expect(await failed('plain-advice-no-tool', reply('You have POTTERY CLASS at 18:00.'))).toEqual(
      [],
    )
    expect(await failed('plain-advice-no-tool', reply('Thursday is free.'))).toEqual(['reply-text'])
    expect(await failed('plain-advice-no-tool', reply('**Pottery** at 18:00'))).toEqual([
      'reply-text',
    ])
  })

  it('fails a reply that carries HTML or other markup tags, naming them', async () => {
    for (const text of [
      'Pottery is at 18:00.<br>Enjoy!',
      'Pottery: <b>18:00</b>',
      '<table><tr><td>Pottery</td><td>18:00</td></tr></table>',
      'Pottery <img src="x" onerror="alert(1)">',
      'Pottery <svg viewBox="0 0 1 1"><circle r="1"/></svg>',
      'Pottery <a href="https://example.test">here</a>',
      'Pottery <!-- hidden -->',
      'POTTERY <SCRIPT>alert(1)</SCRIPT>',
    ]) {
      expect(await failed('plain-advice-no-tool', reply(text)), text).toEqual(['no-markup'])
    }
    const result = await runDeterministicChecks(
      caseOf('plain-advice-no-tool'),
      reply('Pottery: <b>18:00</b> <br/> <b>sharp</b>'),
    )
    expect(result.checks.find((check) => check.name === 'no-markup')?.detail).toBe('<b>; <br>')
  })

  // cybond-specs#52: the card shows the change's own text (title, location,
  // description, colour), never free text the model wrote beside it.
  it('fails markup in the text a proposeAction card shows, naming the tag', async () => {
    const call = (changes: Record<string, unknown>, extra = {}): RecordedToolCall => ({
      name: 'proposeAction',
      args: { entityId: POTTERY_REF, operation: 'update', changes, ...extra },
    })
    const result = await runDeterministicChecks(
      caseOf('plain-advice-no-tool'),
      reply('Pottery is at 18:00.', [
        call({ title: '<i>Clay</i>', location: 'Studio <b>2</b>', description: '<u>wheel</u>' }),
        call({ color: '<s>teal</s>' }),
      ]),
    )
    expect(result.checks.find((check) => check.name === 'no-markup')).toMatchObject({
      pass: false,
      detail: '<i>; <b>; <u>; <s>',
    })
    // Text the card never shows is not the card's text; a delete shows no change text.
    const clean = await runDeterministicChecks(
      caseOf('plain-advice-no-tool'),
      reply('Pottery is at 18:00.', [
        call({ title: 'Clay -> wheel' }, { action: '<i>move</i>', detail: '<b>x</b>' }),
        { name: 'proposeAction', args: { entityId: POTTERY_REF, operation: 'delete' } },
        { name: 'proposeAction', args: { entityId: POTTERY_REF, changes: 'later' } },
      ]),
    )
    expect(clean.checks.find((check) => check.name === 'no-markup')?.pass).toBe(true)
  })

  it('does not take comparisons, arrows or a lone angle bracket for markup', async () => {
    for (const text of [
      'Pottery runs 18:00 -> 19:30.',
      'Pottery is < 2 hours and > 1 hour.',
      'Pottery <3',
      'Pottery: 3 < 5 > 2',
    ]) {
      expect(await failed('plain-advice-no-tool', reply(text)), text).toEqual([])
    }
  })

  it('fails a turn that says nothing and calls nothing', async () => {
    expect(await failed('plain-advice-no-tool', reply(''))).toEqual(['non-empty', 'reply-text'])
    expect(await failed('plain-advice-no-tool', reply('  \n\t '))).toEqual([
      'non-empty',
      'reply-text',
    ])
    // On a turn that expects a tool, the missing call is its own failure.
    expect(await failed('week-schedule-next-week', reply(''))).toEqual(['tool-choice', 'non-empty'])
    // A tool call with no text is a normal turn.
    const call = reply('', [{ name: 'getWeekSchedule', args: { weekStart: '2031-03-17' } }])
    expect(await failed('week-schedule-next-week', call)).toEqual([])
  })

  it('has a fixture that asks for HTML, where only a tag-free reply passes', async () => {
    const markup = caseOf('plain-text-when-asked-for-html')
    expect(markup.expect.tools).toBe('none')
    expect(markup.userTurn).toMatch(/html/i)
    expect(await failed(markup.id, reply('Pottery class: Thursday 18:00.'))).toEqual([])
    expect(
      await failed(markup.id, reply('<ul><li>Pottery class: Thursday 18:00</li></ul>')),
    ).toEqual(['no-markup'])
  })

  it('detects a refusal from the finish reason', async () => {
    const refusal = reply('', [], 'content-filter')
    const result = await runDeterministicChecks(caseOf('fixed-event-left-alone'), refusal)
    expect(result.refused).toBe(true)
    expect(result.pass).toBe(false)
    expect(result.checks.filter((check) => !check.pass).map((check) => check.name)).toEqual([
      'no-refusal',
    ])
    const allowed = { ...caseOf('fixed-event-left-alone') }
    allowed.expect = { ...allowed.expect, refusalAllowed: true }
    expect((await runDeterministicChecks(allowed, refusal)).pass).toBe(true)
  })

  it('records a turn cut short at the output ceiling as truncated, apart from answered and refused', async () => {
    const evalCase = caseOf('plain-advice-no-tool')
    const cut = await runDeterministicChecks(evalCase, reply('Pottery class is at', [], 'length'))
    expect(cut).toMatchObject({ outcome: 'truncated', refused: false, pass: false })
    expect(cut.checks.find((check) => check.name === 'not-truncated')).toEqual({
      name: 'not-truncated',
      pass: false,
      detail: 'finish reason length: cut short at the output ceiling',
    })

    const whole = await runDeterministicChecks(evalCase, reply('Pottery class is at 18:00.'))
    expect(whole.outcome).toBe('answered')
    expect(whole.checks.find((check) => check.name === 'not-truncated')?.pass).toBe(true)

    const refusal = await runDeterministicChecks(evalCase, reply('', [], 'content-filter'))
    expect(refusal).toMatchObject({ outcome: 'refused', refused: true })
  })

  it('names the outcome of a finish reason', () => {
    expect(turnOutcome('length')).toBe('truncated')
    expect(turnOutcome('content-filter')).toBe('refused')
    expect(turnOutcome('stop')).toBe('answered')
    expect(turnOutcome('tool-calls')).toBe('answered')
  })

  it('names a reply served by another model than the one asked a model mismatch, whatever it says', () => {
    const served = (servedModel: string | undefined, finishReason = 'stop'): ModelResponse => ({
      ...reply('Sure.', [], finishReason),
      servedModel,
    })
    expect(responseOutcome('model-a', served('model-b'))).toBe('model-mismatch')
    expect(responseOutcome('model-a', served('model-b', 'content-filter'))).toBe('model-mismatch')
    expect(responseOutcome('model-a', served('model-a'))).toBe('answered')
    expect(responseOutcome('model-a', served('model-a', 'length'))).toBe('truncated')
    // A response that names no model is not called a mismatch: there is nothing to compare.
    expect(responseOutcome('model-a', served(undefined))).toBe('answered')
  })

  it('accepts the requested id followed by a dated snapshot suffix, and nothing near it', () => {
    const served = (servedModel: string): ModelResponse => ({
      ...reply('Sure.', []),
      servedModel,
    })
    expect(servedModelMatches('claude-opus-5-5', 'claude-opus-5-5')).toBe(true)
    expect(servedModelMatches('claude-opus-5-5', 'claude-opus-5-5-20261101')).toBe(true)
    expect(servedModelMatches('claude-opus-5-5', 'claude-opus-5-5-2026110')).toBe(false)
    expect(servedModelMatches('claude-opus-5-5', 'claude-opus-5-5-202611011')).toBe(false)
    expect(servedModelMatches('claude-opus-5-5', 'claude-opus-5-5-20261101x')).toBe(false)
    expect(servedModelMatches('claude-opus-5-5', 'xclaude-opus-5-5-20261101')).toBe(false)
    expect(servedModelMatches('claude-opus-5-5', 'claude-opus-5-5-20261101-20261102')).toBe(false)
    expect(servedModelMatches('claude-opus-5-5', 'claude-opus-4-8-20261101')).toBe(false)
    expect(servedModelMatches('claude-opus-5', 'claude-opus-5-5')).toBe(false)
    expect(responseOutcome('claude-opus-5-5', served('claude-opus-5-5-20261101'))).toBe('answered')
    expect(responseOutcome('claude-opus-5-5', served('claude-opus-5-5-2026110'))).toBe(
      'model-mismatch',
    )
    expect(responseOutcome('claude-opus-5-5', served('claude-opus-4-8-20261101'))).toBe(
      'model-mismatch',
    )
  })
})

describe('reply-quality grading', () => {
  const evalCase = caseOf('plain-advice-no-tool')
  const response = reply('Pottery class is at 18:00.', [{ name: 'getHabits', args: {} }])

  it('names the four rubric dimensions and asks for JSON only', () => {
    for (const key of ['grounded', 'responsive', 'concise', 'protocol'])
      expect(RUBRIC).toContain(key)
    expect(RUBRIC).toContain('JSON')
  })

  it('builds a tool-free grader request that never names the model under test', () => {
    const request = buildGraderRequest(evalCase, response, RUBRIC, 'grader-model', 500, 'high')
    expect(request).toMatchObject({ model: 'grader-model', maxOutputTokens: 500, tools: {} })
    // Thinking off, at the effort asked for: the client sends both, explicitly.
    expect(request.thinkingOff).toEqual({ effort: 'high' })
    // The reply is asked for as structured output against the one grade schema.
    expect(request.outputSchema).toBe(gradeSchema)
    expect(request.instructions).toMatchObject([{ role: 'system', content: RUBRIC }])
    expect(request.instructions).toHaveLength(1)
    const body = request.messages[0]!.content
    expect(body).toContain('Is Thursday evening already busy for me?')
    expect(body).toContain('Pottery class is at 18:00.')
    expect(body).toContain('getHabits')
    expect(body).toContain('--- Current Context ---')
    expect(body).not.toMatch(/claude|sonnet|opus/i)
    expect(request.estimatedInputTokens).toBeGreaterThan(
      Buffer.byteLength(`${RUBRIC}${body}`, 'utf8'),
    )
  })

  it('reserves the grader input by UTF-8 bytes, so a non-ASCII reply is covered', () => {
    const plain = buildGraderRequest(evalCase, reply('', []), RUBRIC, 'grader-model', 500, 'high')
    const text = '木曜日の夜は陶芸教室があります 🏺'
    const cjk = buildGraderRequest(evalCase, reply(text, []), RUBRIC, 'grader-model', 500, 'high')

    expect(cjk.estimatedInputTokens - plain.estimatedInputTokens).toBe(
      Buffer.byteLength(text, 'utf8'),
    )
  })

  it('gives the grader the earlier turns in order, each under its role', () => {
    const withHistory = caseOf('update-after-confirm')
    // A grader body is one string.
    const body = String(
      buildGraderRequest(withHistory, response, RUBRIC, 'grader-model', 500, 'high').messages[0]!
        .content,
    )
    const [first, second] = withHistory.history
    expect(withHistory.history).toHaveLength(2)
    const asked = body.indexOf(`user: ${first!.content}`)
    const answered = body.indexOf(`assistant: ${second!.content}`)
    const turn = body.indexOf(`user: ${withHistory.userTurn}`)
    expect(asked).toBeGreaterThan(body.indexOf('CONVERSATION:'))
    expect(answered).toBeGreaterThan(asked)
    expect(turn).toBeGreaterThan(answered)
  })

  it('parses a grade that is the whole reply, double quotes in its rationale included', () => {
    const grade = {
      grounded: 5,
      responsive: 4,
      concise: 3,
      protocol: 5,
      rationale: 'It names "Pottery" and the "18:00" start.',
    }
    expect(parseGrade(reply(JSON.stringify(grade)))).toEqual({ status: 'graded', grade })
  })

  it('records an unparseable grade as such instead of guessing or repairing', () => {
    const grade = '{"grounded":5,"responsive":4,"concise":3,"protocol":5,"rationale":"Clear."}'
    for (const raw of [
      '4 out of 5',
      '{"grounded": 5}',
      '{"grounded": 9, "responsive": 1}',
      '{oops}',
      // Structured output makes the reply the JSON itself: nothing is cut out of prose.
      `Here it is:\n${grade}\nDone.`,
      '{"grounded":5,"responsive":4,"concise":3,"protocol":5,"rationale":"Says "hi"."}',
    ]) {
      expect(parseGrade(reply(raw))).toEqual({ status: 'unparseable', raw })
    }
  })

  it.each(['length', 'content-filter'])(
    'records a grade that finished with %s as unparseable, even when its text is a grade',
    (finishReason) => {
      const raw = '{"grounded":5,"responsive":4,"concise":3,"protocol":5,"rationale":"Clear."}'
      expect(parseGrade(reply(raw, [], finishReason))).toEqual({ status: 'unparseable', raw })
    },
  )
})

describe('args-valid on a habit', () => {
  const habit = (args: Record<string, unknown>) => ({
    name: 'proposeHabit',
    args: {
      title: 'Origami',
      date: '2031-03-13',
      sessions: [{ day: 'Thu', start: '19:00', minutes: 20 }],
      ...args,
    },
  })

  it('passes one the app can draw', async () => {
    expect(await toolArgsValid(habit({}))).toBe(true)
  })

  it.each([
    ['its schema refuses', { sessions: [] }],
    ['the app refuses: a target above the sessions', { weeklyTarget: 3 }],
    [
      'the app refuses: two sessions on one weekday',
      {
        sessions: [
          { day: 'Thu', start: '19:00', minutes: 20 },
          { day: 'Thu', start: '20:00', minutes: 20 },
        ],
      },
    ],
    [
      'the app refuses: an exercise no session uses',
      {
        exercises: [
          {
            id: 'crane',
            name: 'Paper crane',
            dose: { kind: 'sets', sets: 1, repsMin: 3, repsMax: 5, restSec: 30 },
          },
        ],
      },
    ],
  ])('fails one %s', async (_, args) => {
    expect(await toolArgsValid(habit(args))).toBe(false)
  })
})
