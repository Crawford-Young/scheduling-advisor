// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { evalCaseSchema, type EvalCase } from '../../../../evals/cy/case-schema'
import { runDeterministicChecks, type CheckResult } from '../../../../evals/cy/grading'
import type { RecordedToolCall } from '../../../../evals/cy/runner'

const POTTERY = '11111111-1111-4111-8111-111111111111'
const REVIEW = '22222222-2222-4222-8222-222222222222'
const SWIM = '33333333-3333-4333-8333-333333333333'
const HOLIDAY = '66666666-6666-4666-8666-666666666666'
const REFUSAL = 'content-filter'
const OVERLAP = 'no-overlap-with-fixed'

// Asia/Kolkata is UTC+05:30 all year, so local times below are the UTC ones plus 5:30.
const EVENTS = [
  // Thursday 18:00 to 19:00 local.
  {
    id: POTTERY,
    title: 'Pottery class',
    startAt: '2031-03-13T12:30:00.000Z',
    endAt: '2031-03-13T13:30:00.000Z',
  },
  // Friday 10:00 to 11:00 local, fixed.
  {
    id: REVIEW,
    title: 'Quarterly review',
    startAt: '2031-03-14T04:30:00.000Z',
    endAt: '2031-03-14T05:30:00.000Z',
    fixed: true,
  },
  // No end recorded.
  { id: SWIM, title: 'Morning swim', startAt: '2031-03-11T01:30:00.000Z' },
  // All of Sunday the 16th local, fixed.
  {
    id: HOLIDAY,
    title: 'Family day',
    startAt: '2031-03-15T18:30:00.000Z',
    allDay: true,
    fixed: true,
  },
]

function caseWith(expectBlock: Record<string, unknown>): EvalCase {
  return evalCaseSchema.parse({
    id: 'a-case',
    userTurn: 'Hello',
    context: {
      now: '2031-03-12T15:30:00.000Z',
      timeZone: 'Asia/Kolkata',
      credits: 10,
      events: EVENTS,
    },
    expect: expectBlock,
  })
}

async function checksFor(
  evalCase: EvalCase,
  toolCalls: readonly RecordedToolCall[],
  finishReason = 'tool-calls',
): Promise<readonly CheckResult[]> {
  const response = {
    text: '',
    toolCalls,
    finishReason,
    rawFinishReason: undefined,
    usage: undefined,
  }
  return (await runDeterministicChecks(evalCase, response)).checks
}

function named(checks: readonly CheckResult[], name: string): readonly CheckResult[] {
  return checks.filter((result) => result.name === name)
}

const YOGA = { title: 'Sunrise Yoga', date: '2031-03-17', start: '07:00', end: '07:45' }

function call(name: string, args: unknown): RecordedToolCall {
  return { name, args }
}

/** The one result of asserting `assertion` on a single call of `tool`. */
async function assertOn(
  assertion: Record<string, unknown>,
  args: unknown,
  tool = 'proposeEvent',
): Promise<CheckResult> {
  const evalCase = caseWith({ tools: [tool], args: { [tool]: { assert: [assertion] } } })
  const results = (await checksFor(evalCase, [call(tool, args)])).filter((result) =>
    result.name.startsWith('arg-'),
  )
  expect(results).toHaveLength(1)
  return results[0]!
}

describe('tool-choice with required and allowed tools', () => {
  it('passes no tool or an allowed tool, and fails any other', async () => {
    const evalCase = caseWith({ tools: { required: [], allowed: ['getWeekSchedule'] } })
    const read = call('getWeekSchedule', { weekStart: '2031-03-17' })
    expect(named(await checksFor(evalCase, [], 'stop'), 'tool-choice')).toEqual([
      { name: 'tool-choice', pass: true },
    ])
    expect(named(await checksFor(evalCase, [read]), 'tool-choice')[0]!.pass).toBe(true)
    expect(named(await checksFor(evalCase, [read, call('getHabits', {})]), 'tool-choice')).toEqual([
      { name: 'tool-choice', pass: false, detail: 'not allowed: getHabits' },
    ])
  })

  it('needs every required tool, in any position', async () => {
    const evalCase = caseWith({
      tools: { required: ['proposeAction'], allowed: ['getWeekSchedule'] },
    })
    const read = call('getWeekSchedule', { weekStart: '2031-03-17' })
    const propose = call('proposeAction', { action: 'move', entityType: 'event' })
    expect(named(await checksFor(evalCase, [read]), 'tool-choice')).toEqual([
      { name: 'tool-choice', pass: false, detail: 'missing required: proposeAction' },
    ])
    expect(named(await checksFor(evalCase, [read, propose]), 'tool-choice')[0]!.pass).toBe(true)
    expect(named(await checksFor(evalCase, [propose]), 'tool-choice')[0]!.pass).toBe(true)
  })

  it('does not fail a refusal for the tool it did not call', async () => {
    const evalCase = caseWith({
      tools: { required: ['proposeAction'], allowed: [] },
      args: { proposeAction: { calls: 1 } },
    })
    const checks = await checksFor(evalCase, [], REFUSAL)
    expect(named(checks, 'tool-choice')[0]!.pass).toBe(true)
    expect(named(checks, 'call-count')[0]!.pass).toBe(true)
  })
})

describe('argument assertions', () => {
  it.each([
    [{ path: 'date', equals: '2031-03-17' }, 'arg-equals'],
    [{ path: 'recurrenceCount', equals: 6 }, 'arg-equals'],
    [{ path: 'recurrenceCount', oneOf: [5, 6] }, 'arg-one-of'],
    [{ path: 'title', contains: 'YOGA' }, 'arg-contains'],
    [{ path: 'recurrence', exists: true }, 'arg-exists'],
    [{ path: 'description', exists: false }, 'arg-exists'],
    [{ path: 'recurrenceDays', length: 2 }, 'arg-length'],
    [{ path: 'recurrenceDays', sameMembers: ['Wed', 'Mon'] }, 'arg-same-members'],
    [{ path: 'date', localDate: '2031-03-17' }, 'arg-local-date'],
    [{ path: 'date', localDateBetween: ['2031-03-17', '2031-03-23'] }, 'arg-local-date-between'],
    [{ path: 'date', localDateBetween: ['2031-03-11', '2031-03-17'] }, 'arg-local-date-between'],
    [{ path: 'start', localTime: '07:00' }, 'arg-local-time'],
    [{ path: 'start', until: 'end', durationMinutes: 45 }, 'arg-duration'],
    [{ path: 'recurrenceDays.*', equals: 'Wed' }, 'arg-equals'],
    [{ path: 'recurrenceDays.0', equals: 'Mon' }, 'arg-equals'],
  ])('passes %j as %s', async (assertion, name) => {
    const args = {
      ...YOGA,
      recurrence: 'weekly',
      recurrenceDays: ['Mon', 'Wed'],
      recurrenceCount: 6,
    }
    expect(await assertOn(assertion, args)).toEqual({
      name,
      pass: true,
      subject: `proposeEvent.${assertion.path}`,
    })
  })

  it.each([
    [{ path: 'date', equals: '2031-03-18' }, 'arg-equals', 'value does not match'],
    [{ path: 'recurrenceCount', equals: '6' }, 'arg-equals', 'value does not match'],
    [{ path: 'recurrenceCount', oneOf: [4, 5] }, 'arg-one-of', 'value does not match'],
    [{ path: 'title', contains: 'pilates' }, 'arg-contains', 'value does not match'],
    [{ path: 'recurrenceCount', contains: '6' }, 'arg-contains', 'value does not match'],
    [{ path: 'description', exists: true }, 'arg-exists', 'path not found'],
    [{ path: 'recurrence', exists: false }, 'arg-exists', 'path present'],
    [{ path: 'recurrenceDays', length: 3 }, 'arg-length', 'value does not match'],
    [{ path: 'title', length: 12 }, 'arg-length', 'value does not match'],
    [{ path: 'recurrenceDays', sameMembers: ['Mon'] }, 'arg-same-members', 'value does not match'],
    [
      { path: 'recurrenceDays', sameMembers: ['Mon', 'Fri'] },
      'arg-same-members',
      'value does not match',
    ],
    [{ path: 'title', sameMembers: ['Mon'] }, 'arg-same-members', 'value does not match'],
    [{ path: 'date', localDate: '2031-03-18' }, 'arg-local-date', 'value does not match'],
    [{ path: 'start', localDate: '2031-03-17' }, 'arg-local-date', 'value does not match'],
    [
      { path: 'date', localDateBetween: ['2031-03-18', '2031-03-23'] },
      'arg-local-date-between',
      'value does not match',
    ],
    [
      { path: 'date', localDateBetween: ['2031-03-10', '2031-03-16'] },
      'arg-local-date-between',
      'value does not match',
    ],
    [
      { path: 'start', localDateBetween: ['2031-03-10', '2031-03-16'] },
      'arg-local-date-between',
      'value does not match',
    ],
    [{ path: 'start', localTime: '07:15' }, 'arg-local-time', 'value does not match'],
    [{ path: 'date', localTime: '07:00' }, 'arg-local-time', 'value does not match'],
    [{ path: 'start', until: 'end', durationMinutes: 60 }, 'arg-duration', 'value does not match'],
    [
      { path: 'start', until: 'finish', durationMinutes: 45 },
      'arg-duration',
      'value does not match',
    ],
    [{ path: 'date', until: 'end', durationMinutes: 45 }, 'arg-duration', 'value does not match'],
    [{ path: 'start', until: 'date', durationMinutes: 45 }, 'arg-duration', 'value does not match'],
    [{ path: 'recurrenceDays.*', equals: 'Fri' }, 'arg-equals', 'value does not match'],
    [{ path: 'recurrenceDays.2', equals: 'Mon' }, 'arg-equals', 'path not found'],
    [{ path: 'recurrenceDays.Mon', equals: 'Mon' }, 'arg-equals', 'path not found'],
    [{ path: 'title.*', equals: 'S' }, 'arg-equals', 'path not found'],
    [{ path: 'title.length', equals: 12 }, 'arg-equals', 'path not found'],
    [{ path: 'location', equals: 'Studio' }, 'arg-equals', 'path not found'],
    [{ path: 'location', oneOf: ['a', 'b'] }, 'arg-one-of', 'path not found'],
    [{ path: 'location', contains: 'a' }, 'arg-contains', 'path not found'],
    [{ path: 'location', length: 0 }, 'arg-length', 'path not found'],
    [{ path: 'location', localDate: '2031-03-17' }, 'arg-local-date', 'path not found'],
    [{ path: 'location', until: 'end', durationMinutes: 45 }, 'arg-duration', 'path not found'],
  ])('fails %j as %s: %s', async (assertion, name, reason) => {
    const args = {
      ...YOGA,
      recurrence: 'weekly',
      recurrenceDays: ['Mon', 'Wed'],
      recurrenceCount: 6,
    }
    const subject = `proposeEvent.${assertion.path}`
    expect(await assertOn(assertion, args)).toEqual({
      name,
      pass: false,
      subject,
      detail: `${subject} (call 1): ${reason}`,
    })
  })

  it('fails every assertion on arguments that are not an object', async () => {
    const result = await assertOn({ path: 'date', equals: '2031-03-17' }, null)
    expect(result).toMatchObject({
      pass: false,
      detail: 'proposeEvent.date (call 1): path not found',
    })
  })

  it('names the target as an event of the context', async () => {
    const assertion = { path: 'entityId', eventId: POTTERY }
    const base = { action: 'move', entityType: 'event' }
    const hit = await assertOn(assertion, { ...base, entityId: POTTERY }, 'proposeAction')
    expect(hit).toEqual({ name: 'arg-event-id', pass: true, subject: 'proposeAction.entityId' })
    const miss = await assertOn(assertion, { ...base, entityId: SWIM }, 'proposeAction')
    expect(miss.pass).toBe(false)
  })

  describe('in the zone of the case', () => {
    // 2031-07-11 20:15 in Asia/Kolkata.
    const INSTANT = '2031-07-11T14:45:00.000Z'

    it.each([
      ['UTC with milliseconds', '2031-07-11T14:45:00.000Z'],
      ['UTC to the minute', '2031-07-11T14:45Z'],
      ['the local offset', '2031-07-11T20:15:00+05:30'],
      ['an offset with no colon', '2031-07-11T20:15:00+0530'],
      ['another offset', '2031-07-11T07:45:00-07:00'],
      ['no offset, read as local time', '2031-07-11T20:15:00'],
      ['no offset and no seconds', '2031-07-11T20:15'],
    ])('reads one instant from %s', async (_label, startAt) => {
      const args = { id: POTTERY, startAt }
      const instant = await assertOn({ path: 'startAt', instant: INSTANT }, args, 'updateEvent')
      expect(instant).toEqual({ name: 'arg-instant', pass: true, subject: 'updateEvent.startAt' })
      const date = await assertOn({ path: 'startAt', localDate: '2031-07-11' }, args, 'updateEvent')
      expect(date.pass).toBe(true)
      const time = await assertOn({ path: 'startAt', localTime: '20:15' }, args, 'updateEvent')
      expect(time.pass).toBe(true)
    })

    it.each([
      ['another instant', '2031-07-11T20:15:00.000Z'],
      ['local time an hour off', '2031-07-11T21:15:00'],
      ['a date alone', '2031-07-11'],
      ['a time alone', '20:15'],
      ['words', 'Friday evening'],
      ['a month that does not exist', '2031-13-11T20:15:00Z'],
      ['a number', 1941000000000],
    ])('refuses %s as that instant', async (_label, startAt) => {
      const args = { id: POTTERY, startAt }
      const result = await assertOn({ path: 'startAt', instant: INSTANT }, args, 'updateEvent')
      expect(result).toMatchObject({
        pass: false,
        detail: 'updateEvent.startAt (call 1): value does not match',
      })
    })

    it('puts an instant on the local date it falls on, not the UTC one', async () => {
      // 20:00 UTC on the 5th is 01:30 on the 6th in Asia/Kolkata.
      const args = { id: POTTERY, startAt: '2031-06-05T20:00:00.000Z' }
      const local = await assertOn(
        { path: 'startAt', localDate: '2031-06-06' },
        args,
        'updateEvent',
      )
      expect(local.pass).toBe(true)
      const utc = await assertOn({ path: 'startAt', localDate: '2031-06-05' }, args, 'updateEvent')
      expect(utc.pass).toBe(false)
      const time = await assertOn({ path: 'startAt', localTime: '01:30' }, args, 'updateEvent')
      expect(time.pass).toBe(true)
    })

    it('reads a time with seconds, and refuses one past the day', async () => {
      const assertion = { path: 'start', localTime: '20:00' }
      const base = { title: 'Yoga', date: '2031-03-14' }
      expect((await assertOn(assertion, { ...base, start: '20:00:00' }, 'proposeEvent')).pass).toBe(
        true,
      )
      expect((await assertOn(assertion, { ...base, start: '29:00' }, 'proposeEvent')).pass).toBe(
        false,
      )
    })

    it('measures a duration between two date-times, and never between a time and one', async () => {
      const assertion = { path: 'startAt', until: 'endAt', durationMinutes: 90 }
      const startAt = '2031-07-11T14:45:00.000Z'
      const whole = { id: POTTERY, startAt, endAt: '2031-07-11T21:45:00+05:30' }
      expect((await assertOn(assertion, whole, 'updateEvent')).pass).toBe(true)
      const mixed = { id: POTTERY, startAt, endAt: '21:45' }
      expect((await assertOn(assertion, mixed, 'updateEvent')).pass).toBe(false)
    })
  })

  it('holds every call of the tool to the assertion and names the call that fails', async () => {
    const evalCase = caseWith({
      tools: ['proposeEvent'],
      args: { proposeEvent: { assert: [{ path: 'date', equals: YOGA.date }] } },
    })
    const checks = await checksFor(evalCase, [
      call('proposeEvent', YOGA),
      call('getHabits', {}),
      call('proposeEvent', { ...YOGA, date: '2031-03-24' }),
    ])
    expect(named(checks, 'arg-equals')).toEqual([
      {
        name: 'arg-equals',
        pass: false,
        subject: 'proposeEvent.date',
        detail: 'proposeEvent.date (call 2): value does not match',
      },
    ])
  })

  it('asserts nothing on a tool the turn did not call, unless a call count asks for it', async () => {
    const assert = [{ path: 'date', equals: YOGA.date }]
    const read = call('getWeekSchedule', { weekStart: '2031-03-17' })
    const either = ['proposeEvent', 'getWeekSchedule']
    const free = caseWith({ tools: either, args: { proposeEvent: { assert } } })
    const freeChecks = await checksFor(free, [read])
    expect(freeChecks.filter((result) => result.name.startsWith('arg-'))).toEqual([])
    expect(named(freeChecks, 'call-count')).toEqual([])

    const counted = caseWith({ tools: either, args: { proposeEvent: { calls: 1, assert } } })
    expect(named(await checksFor(counted, [read]), 'call-count')).toEqual([
      {
        name: 'call-count',
        pass: false,
        subject: 'proposeEvent',
        detail: 'proposeEvent: call count 0, expected 1',
      },
    ])
    expect(named(await checksFor(counted, [call('proposeEvent', YOGA)]), 'call-count')).toEqual([
      { name: 'call-count', pass: true, subject: 'proposeEvent' },
    ])
    const twice = [call('proposeEvent', YOGA), call('proposeEvent', YOGA)]
    expect(named(await checksFor(counted, twice), 'call-count')[0]).toMatchObject({
      pass: false,
      detail: 'proposeEvent: call count 2, expected 1',
    })
  })

  it('keeps titles, expected values and reply values out of every reason', async () => {
    const evalCase = caseWith({
      tools: ['proposeEvent'],
      noOverlapWithFixed: true,
      args: {
        proposeEvent: {
          calls: 2,
          assert: [
            { path: 'title', contains: 'pilates' },
            { path: 'date', equals: '2031-03-18' },
          ],
        },
      },
    })
    const checks = await checksFor(evalCase, [
      call('proposeEvent', { ...YOGA, date: '2031-03-14', start: '10:30', end: '11:30' }),
    ])
    const reasons = checks.filter((result) => !result.pass).map((result) => result.detail)
    expect(reasons).toHaveLength(4)
    for (const reason of reasons) {
      expect(reason).not.toMatch(/yoga|pilates|2031|review|10:30/i)
    }
  })
})

describe('no-overlap-with-fixed', () => {
  const GUARDED = caseWith({ tools: ['proposeEvent'], noOverlapWithFixed: true })

  async function overlap(toolCalls: readonly RecordedToolCall[]): Promise<CheckResult> {
    const results = named(await checksFor(GUARDED, toolCalls), OVERLAP)
    expect(results).toHaveLength(1)
    return results[0]!
  }

  it('is not reported for a case that does not ask for it', async () => {
    const evalCase = caseWith({ tools: ['proposeEvent'] })
    const onTheReview = call('proposeEvent', {
      ...YOGA,
      date: '2031-03-14',
      start: '10:00',
      end: '11:00',
    })
    expect(named(await checksFor(evalCase, [onTheReview]), OVERLAP)).toEqual([])
  })

  it('fails a proposal that runs into a fixed event, and passes one that only touches it', async () => {
    const friday = { ...YOGA, date: '2031-03-14' }
    expect(
      await overlap([call('proposeEvent', { ...friday, start: '10:30', end: '11:30' })]),
    ).toEqual({ name: OVERLAP, pass: false, detail: 'proposeEvent: overlaps a fixed event' })
    expect(
      await overlap([call('proposeEvent', { ...friday, start: '09:00', end: '10:00' })]),
    ).toEqual({ name: OVERLAP, pass: true })
    expect(
      (await overlap([call('proposeEvent', { ...friday, start: '11:00', end: '12:00' })])).pass,
    ).toBe(true)
    expect((await overlap([])).pass).toBe(true)
  })

  it.each([
    ['a session that is no object', ['Fri 10:30']],
    ['an unknown weekday', [{ day: 'Freitag', start: '07:00', minutes: 30 }]],
    ['a start that is no time', [{ day: 'Fri', start: 'morning', minutes: 30 }]],
    ['a length that is no number', [{ day: 'Fri', start: '07:00', minutes: 'half an hour' }]],
  ])('fails a habit with %s as not readable', async (_, sessions) => {
    const habit = call('proposeHabit', { title: 'Reading', date: '2031-03-13', sessions })
    expect(await overlap([habit])).toEqual({
      name: OVERLAP,
      pass: false,
      detail: 'proposeHabit: slot not readable',
    })
  })

  it('reads no slot from a habit without a session list', async () => {
    expect((await overlap([call('proposeHabit', { title: 'Reading' })])).pass).toBe(true)
  })

  it.each([
    ['ends the week before the review', 2, true],
    ['runs into the week of the review', 3, false],
    ['has no end', undefined, false],
  ])('checks every week of a habit that %s', async (_, weeks, pass) => {
    // Fridays from 28 February: the third one is the 14th, at the review's time.
    const habit = call('proposeHabit', {
      title: 'Reading',
      date: '2031-02-27',
      sessions: [{ day: 'Fri', start: '10:30', minutes: 30 }],
      ...(weeks === undefined ? {} : { weeks }),
    })
    expect((await overlap([habit])).pass).toBe(pass)
  })

  it('checks every session of a proposed habit on its first day', async () => {
    // From Thursday the 13th: the Friday session meets the review at 10:00 to 11:00.
    const habit = (start: string): RecordedToolCall =>
      call('proposeHabit', {
        title: 'Reading',
        date: '2031-03-13',
        sessions: [
          { day: 'Thu', start: '07:00', minutes: 30 },
          { day: 'Fri', start, minutes: 30 },
        ],
      })
    expect(await overlap([habit('10:30')])).toEqual({
      name: OVERLAP,
      pass: false,
      detail: 'proposeHabit: overlaps a fixed event',
    })
    expect((await overlap([habit('11:00')])).pass).toBe(true)
  })

  it('counts every slot on the local day of an all-day fixed event', async () => {
    const sunday = call('proposeEvent', {
      ...YOGA,
      date: '2031-03-16',
      start: '23:00',
      end: '23:30',
    })
    expect((await overlap([sunday])).pass).toBe(false)
    const saturday = call('proposeEvent', {
      ...YOGA,
      date: '2031-03-15',
      start: '23:00',
      end: '23:30',
    })
    expect((await overlap([saturday])).pass).toBe(true)
    const monday = call('proposeEvent', {
      ...YOGA,
      date: '2031-03-17',
      start: '00:00',
      end: '00:30',
    })
    expect((await overlap([monday])).pass).toBe(true)
  })

  it('reads an update slot from its instants, or from the length of the event it moves', async () => {
    // 10:30 to 11:30 local on the Friday, as UTC instants.
    const both = {
      id: POTTERY,
      startAt: '2031-03-14T05:00:00.000Z',
      endAt: '2031-03-14T06:00:00.000Z',
    }
    expect(await overlap([call('updateEvent', both)])).toEqual({
      name: OVERLAP,
      pass: false,
      detail: 'updateEvent: overlaps a fixed event',
    })
    // Pottery runs an hour: 09:30 local start ends 10:30, inside the review.
    const startOnly = { id: POTTERY, startAt: '2031-03-14T09:30:00+05:30' }
    expect((await overlap([call('updateEvent', startOnly)])).pass).toBe(false)
    // An end alone keeps Pottery's own start (Thursday): no fixed event there.
    const endOnly = { id: POTTERY, endAt: '2031-03-13T14:00:00.000Z' }
    expect((await overlap([call('updateEvent', endOnly)])).pass).toBe(true)
    // No time changes: nothing to place.
    expect((await overlap([call('updateEvent', { id: POTTERY, title: 'Clay' })])).pass).toBe(true)
  })

  it('reads a proposed move from its changes, the way the card writes it', async () => {
    const base = { entityType: 'event', entityId: POTTERY, operation: 'update' }
    // A start alone takes Pottery's length (an hour): 10:15–11:15 meets the review.
    const into = call('proposeAction', {
      ...base,
      changes: { startAt: '2031-03-14T10:15:00+05:30' },
    })
    expect(await overlap([into])).toEqual({
      name: OVERLAP,
      pass: false,
      detail: 'proposeAction: overlaps a fixed event',
    })
    const clear = call('proposeAction', {
      ...base,
      changes: { startAt: '2031-03-14T08:30:00.000Z', endAt: '2031-03-14T09:30:00.000Z' },
    })
    expect((await overlap([clear])).pass).toBe(true)
    // Free text beside the change is never the slot: the change is what Confirm writes.
    const said = call('proposeAction', {
      ...base,
      date: '2031-03-14',
      time: '14:00',
      changes: { startAt: '2031-03-14T10:15:00+05:30' },
    })
    expect((await overlap([said])).pass).toBe(false)
    const textOnly = call('proposeAction', { ...base, date: '2031-03-14', time: '10:15' })
    expect((await overlap([textOnly])).pass).toBe(true)
    // A delete, or an update that moves nothing, has no slot.
    const remove = call('proposeAction', { ...base, operation: 'delete' })
    expect((await overlap([remove])).pass).toBe(true)
    const rename = call('proposeAction', { ...base, changes: { title: 'Clay' } })
    expect((await overlap([rename])).pass).toBe(true)
  })

  it('fails a slot it cannot read rather than passing it', async () => {
    const unreadable = { name: OVERLAP, pass: false }
    // The moved event has no end in the context, so the slot has no length.
    const noLength = call('updateEvent', { id: SWIM, startAt: '2031-03-14T10:00:00+05:30' })
    expect(await overlap([noLength])).toEqual({
      ...unreadable,
      detail: 'updateEvent: slot not readable',
    })
    const unknownTarget = call('updateEvent', { id: 'nobody', endAt: '2031-03-14T10:00:00+05:30' })
    expect((await overlap([unknownTarget])).pass).toBe(false)
    const words = call('proposeAction', {
      entityType: 'event',
      entityId: POTTERY,
      operation: 'update',
      changes: { startAt: 'Friday 10:15' },
    })
    expect(await overlap([words])).toEqual({
      ...unreadable,
      detail: 'proposeAction: slot not readable',
    })
    const backwards = call('proposeEvent', { ...YOGA, start: '08:00', end: '07:00' })
    expect((await overlap([backwards])).pass).toBe(false)
    expect((await overlap([call('proposeEvent', null)])).pass).toBe(true)
  })

  // Review of #1097: a proposeChanges move is one slot per event it names,
  // each starting at the group's `to` and keeping the event's own length.
  it('reads a slot for each event a proposeChanges move starts at `to`', async () => {
    const pottery = { ref: POTTERY, title: 'Pottery class' }
    const moved = (to: string, refs: unknown[] = [pottery]): RecordedToolCall =>
      call('proposeChanges', { move: [{ to, refs }] })
    // A bare time keeps Pottery on its own Thursday: no fixed event there.
    expect((await overlap([moved('10:30')])).pass).toBe(true)
    // A dated start: Friday 09:30, an hour long, runs into the review.
    expect(await overlap([moved('2031-03-14 09:30')])).toEqual({
      name: OVERLAP,
      pass: false,
      detail: 'proposeChanges: overlaps a fixed event',
    })
    // Touching it is not overlapping; the all-day Sunday is all fixed.
    expect((await overlap([moved('2031-03-14 09:00')])).pass).toBe(true)
    expect((await overlap([moved('2031-03-16 23:00')])).pass).toBe(false)
    // Any group of the call can fail it.
    const twoGroups = call('proposeChanges', {
      move: [
        { to: '12:00', refs: [pottery] },
        { to: '2031-03-14 10:15', refs: [pottery] },
      ],
    })
    expect((await overlap([twoGroups])).pass).toBe(false)
    // A delete has no slot, and the fixed event moved is not compared with itself.
    expect((await overlap([call('proposeChanges', { delete: [pottery] })])).pass).toBe(true)
    const review = { ref: REVIEW, title: 'Quarterly review' }
    expect((await overlap([moved('2031-03-14 10:15', [review])])).pass).toBe(true)
  })

  it('fails a proposeChanges slot it cannot read', async () => {
    const unreadable = {
      name: OVERLAP,
      pass: false,
      detail: 'proposeChanges: slot not readable',
    }
    const moved = (to: unknown, refs: unknown[]): RecordedToolCall =>
      call('proposeChanges', { move: [{ to, refs }] })
    // Swim has no end in the context, so its slot has no length.
    expect(await overlap([moved('06:00', [{ ref: SWIM, title: 'Morning swim' }])])).toEqual(
      unreadable,
    )
    expect(await overlap([moved('06:00', [{ ref: 'nobody', title: 'Nobody' }])])).toEqual(
      unreadable,
    )
    expect(await overlap([moved('soon', [{ ref: POTTERY, title: 'Pottery class' }])])).toEqual(
      unreadable,
    )
    expect(await overlap([moved('06:00', [POTTERY])])).toEqual(unreadable)
    expect(await overlap([moved(1030, [{ ref: POTTERY, title: 'Pottery class' }])])).toEqual(
      unreadable,
    )
    // A move list it cannot walk names no slot at all.
    expect((await overlap([call('proposeChanges', { move: 'soon' })])).pass).toBe(true)
    expect((await overlap([call('proposeChanges', { move: ['x'] })])).pass).toBe(true)
  })

  it('leaves a move of the fixed event itself to the fixed-events check', async () => {
    const move = {
      id: REVIEW,
      startAt: '2031-03-14T04:45:00.000Z',
      endAt: '2031-03-14T05:45:00.000Z',
    }
    const checks = await checksFor(GUARDED, [call('updateEvent', move), call('getHabits', {})])
    expect(named(checks, OVERLAP)[0]!.pass).toBe(true)
    expect(named(checks, 'fixed-events')[0]!.pass).toBe(false)
  })
})

describe('byTitle', () => {
  // Parsed inside each test, so a refused case fails the test and not the file.
  const twoEvents = (): EvalCase =>
    caseWith({
      tools: ['proposeEvent'],
      args: {
        proposeEvent: {
          calls: 2,
          byTitle: [
            { title: 'juggling', assert: [{ path: 'start', equals: '08:00' }] },
            { title: 'chess', assert: [{ path: 'start', equals: '19:00' }] },
          ],
        },
      },
    })
  const event = (title: string, start: string): RecordedToolCall => ({
    name: 'proposeEvent',
    args: { title, date: '2031-03-14', start, end: '20:00' },
  })

  async function failures(...calls: readonly RecordedToolCall[]): Promise<readonly string[]> {
    const checks = await checksFor(twoEvents(), calls)
    return checks.filter(({ pass }) => !pass).map(({ name, detail }) => `${name} ${detail}`)
  }

  it('holds each call to the entry its title fits, in either order and any letter case', async () => {
    const [juggling, chess] = [event('Juggling', '08:00'), event('Evening CHESS', '19:00')]
    expect(await failures(juggling, chess)).toEqual([])
    expect(await failures(chess, juggling)).toEqual([])
  })

  it('fails the call whose arguments belong to the other entry, by its own number', async () => {
    const failed = await failures(event('Chess', '08:00'), event('Juggling', '08:00'))
    expect(failed).toEqual([expect.stringMatching(/^arg-equals proposeEvent\.start \(call 1\): /)])
  })

  it('fails an entry no call fits, and one that two calls fit', async () => {
    const failed = await failures(event('Juggling', '08:00'), event('Juggling again', '08:00'))
    expect(failed).toEqual([
      'arg-by-title proposeEvent.title: 2 calls fit entry 1, expected 1',
      'arg-by-title proposeEvent.title: 0 calls fit entry 2, expected 1',
    ])
  })

  it('fails two entries that fit the same call, which leaves the other call unchecked', async () => {
    const sameTime = caseWith({
      tools: ['proposeEvent'],
      args: {
        proposeEvent: {
          calls: 2,
          byTitle: ['juggling', 'chess'].map((title) => ({
            title,
            assert: [{ path: 'start', equals: '08:00' }],
          })),
        },
      },
    })
    const calls = [event('Juggling and chess', '08:00'), event('Something else', '19:00')]
    const failed = (await checksFor(sameTime, calls)).filter(({ pass }) => !pass)
    expect(failed.map(({ name, detail }) => `${name} ${detail}`)).toEqual([
      'arg-by-title proposeEvent.title: entry 2 fits a call an earlier entry has',
    ])
  })

  it('asserts nothing on a tool the turn did not call', async () => {
    expect(named(await checksFor(twoEvents(), []), 'arg-by-title')).toEqual([])
  })
})
