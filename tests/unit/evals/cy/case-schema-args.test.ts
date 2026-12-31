// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { CONVERSATION_TYPES, evalCaseSchema, loadCases } from '../../../../evals/cy/case-schema'
import { renderCaseContext } from '../../../../evals/cy/request'
import { conversations } from '@/db/schema'
import { modelTierSchema } from '@/lib/chat/model-tier-core'

const FIXTURES = path.resolve(__dirname, '../../../../evals/cy/fixtures')
const POTTERY = '11111111-1111-4111-8111-111111111111'
const REVIEW = '22222222-2222-4222-8222-222222222222'

const CONTEXT = {
  now: '2031-03-12T15:30:00.000Z',
  timeZone: 'Asia/Kolkata',
  credits: 10,
  events: [
    { id: POTTERY, title: 'Pottery class', startAt: '2031-03-13T12:30:00.000Z' },
    { id: REVIEW, title: 'Quarterly review', startAt: '2031-03-14T04:30:00.000Z', fixed: true },
  ],
}

function withExpect(expectBlock: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return evalCaseSchema.safeParse({
    id: 'a-case',
    userTurn: 'Hello',
    context: CONTEXT,
    expect: { tools: 'none', ...expectBlock },
    ...extra,
  })
}

function withAssertion(assertion: Record<string, unknown>, tool = 'proposeEvent'): boolean {
  return withExpect({ tools: [tool], args: { [tool]: { assert: [assertion] } } }).success
}

describe('case labels: tier and conversationType', () => {
  // Whatever the fixture directory holds, labelled or not: each file passes the schema on its own.
  it('holds every shipped fixture file to the case schema', () => {
    const files = readdirSync(FIXTURES).filter((name) => name.endsWith('.json'))
    expect(files.length).toBeGreaterThan(0)
    for (const name of files) {
      const parsed = evalCaseSchema.safeParse(
        JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')),
      )
      expect(parsed.error, name).toBeUndefined()
    }
    expect(loadCases(FIXTURES)).toHaveLength(files.length)
  })

  it('leaves a case with no label, no args and no overlap flag unlabelled and unasserted', () => {
    const parsed = withExpect({})
    expect(parsed.data?.tier).toBeUndefined()
    expect(parsed.data?.conversationType).toBeUndefined()
    expect(parsed.data?.expect.args).toEqual({})
    expect(parsed.data?.expect.noOverlapWithFixed).toBe(false)
  })

  it("takes the app's own tiers and conversation types and refuses any other value", () => {
    for (const tier of modelTierSchema.options) {
      expect(withExpect({}, { tier }).data?.tier).toBe(tier)
    }
    for (const conversationType of conversations.type.enumValues) {
      expect(withExpect({}, { conversationType }).data?.conversationType).toBe(conversationType)
    }
    expect(withExpect({}, { tier: 'haiku' }).success).toBe(false)
    expect(withExpect({}, { conversationType: 'reflection' }).success).toBe(false)
  })

  it('holds its conversation types to the conversations table', () => {
    expect([...CONVERSATION_TYPES].sort()).toEqual([...conversations.type.enumValues].sort())
  })
})

describe('expect.tools: the required / allowed form', () => {
  it('accepts required and allowed lists beside the two older forms', () => {
    expect(withExpect({ tools: 'none' }).success).toBe(true)
    expect(withExpect({ tools: ['getHabits'] }).success).toBe(true)
    const parsed = withExpect({ tools: { required: [], allowed: ['getWeekSchedule'] } })
    expect(parsed.data?.expect.tools).toEqual({ required: [], allowed: ['getWeekSchedule'] })
  })

  it('refuses a missing list, an unknown key and an unknown tool', () => {
    expect(withExpect({ tools: { required: ['getHabits'] } }).success).toBe(false)
    expect(withExpect({ tools: { required: [], allowed: [], anyOf: [] } }).success).toBe(false)
    expect(withExpect({ tools: { required: ['nope'], allowed: [] } }).success).toBe(false)
  })
})

describe('expect.args: the assertion vocabulary', () => {
  it.each([
    { path: 'date', equals: '2031-06-03' },
    { path: 'recurrenceCount', equals: 3 },
    { path: 'allDay', equals: true },
    { path: 'recurrenceCount', oneOf: [4, 5] },
    { path: 'title', contains: 'yoga' },
    { path: 'addDetails', exists: true },
    { path: 'recurrenceDays', exists: false },
    { path: 'addDetails', length: 1 },
    { path: 'recurrenceDays', sameMembers: ['Mon', 'Wed'] },
    { path: 'entityId', eventId: POTTERY },
    { path: 'startAt', instant: '2031-07-11T08:15:00.000Z' },
    { path: 'startAt', instant: '2031-07-11T13:45:00+05:30' },
    { path: 'startAt', localDate: '2031-06-06' },
    { path: 'weekStart', localDateBetween: ['2031-06-01', '2031-06-07'] },
    { path: 'start', localTime: '19:15' },
    { path: 'start', until: 'end', durationMinutes: 45 },
    { path: 'addDetails.0.items.*.text', contains: 'sunscreen' },
  ])('accepts %j', (assertion) => {
    expect(withAssertion(assertion)).toBe(true)
  })

  it.each([
    ['an unknown operator', { path: 'date', matches: '2031' }],
    ['no operator', { path: 'date' }],
    ['two operators', { path: 'date', equals: 'a', contains: 'a' }],
    ['no path', { equals: 'a' }],
    ['an empty path segment', { path: 'a..b', equals: 1 }],
    ['a bracket path', { path: 'a[0]', equals: 1 }],
    ['an object as the expected value', { path: 'a', equals: { b: 1 } }],
    ['a one-value oneOf', { path: 'a', oneOf: [1] }],
    ['an instant with no offset', { path: 'a', instant: '2031-07-11T08:15:00' }],
    ['a date that is not a date', { path: 'a', localDate: '11/07/2031' }],
    [
      'a date range that runs backwards',
      { path: 'a', localDateBetween: ['2031-06-07', '2031-06-01'] },
    ],
    ['a time with seconds', { path: 'a', localTime: '19:15:00' }],
    ['a time past the day', { path: 'a', localTime: '24:00' }],
    ['a duration with no end path', { path: 'a', durationMinutes: 45 }],
    ['a zero duration', { path: 'a', until: 'b', durationMinutes: 0 }],
    ['a negative length', { path: 'a', length: -1 }],
    ['a wildcard in an absence check', { path: 'items.*.done', exists: false }],
    ['an event id the context does not hold', { path: 'entityId', eventId: 'not-in-context' }],
  ])('refuses %s', (_label, assertion) => {
    expect(withAssertion(assertion)).toBe(false)
  })

  it('takes a series id the context holds, as a habit or a series, and refuses any other', () => {
    const context = {
      ...CONTEXT,
      habits: [{ id: POTTERY, title: 'Swim', pattern: 'Tue 07:00', completed: 0, target: 1 }],
      series: [{ id: REVIEW, title: 'Stand-up', pattern: 'Weekdays 09:30' }],
    }
    const named = (seriesId: string): boolean =>
      withExpect(
        {
          tools: ['proposeSeriesChanges'],
          args: { proposeSeriesChanges: { assert: [{ path: 'changes.0.ref', seriesId }] } },
        },
        { context },
      ).success
    expect(named(POTTERY)).toBe(true)
    expect(named(REVIEW)).toBe(true)
    expect(named('not-in-context')).toBe(false)
  })

  it('takes an exact call count and refuses zero, an unknown key and an unknown tool', () => {
    const parsed = withExpect({ tools: ['proposeEvent'], args: { proposeEvent: { calls: 1 } } })
    expect(parsed.data?.expect.args.proposeEvent).toEqual({ calls: 1, assert: [] })
    expect(withExpect({ args: { proposeEvent: { calls: 0 } } }).success).toBe(false)
    expect(withExpect({ args: { proposeEvent: { calls: 1, each: [] } } }).success).toBe(false)
    expect(withExpect({ args: { nope: { calls: 1 } } }).success).toBe(false)
  })
})

describe('expect.noOverlapWithFixed and the context end time', () => {
  const ENDED = CONTEXT.events.map((event) =>
    event.fixed ? { ...event, endAt: '2031-03-14T05:30:00.000Z' } : event,
  )

  it('needs an end on every timed fixed event, and takes an all-day one without', () => {
    expect(withExpect({ noOverlapWithFixed: true }).success).toBe(false)
    const ended = { context: { ...CONTEXT, events: ENDED } }
    expect(withExpect({ noOverlapWithFixed: true }, ended).success).toBe(true)
    const allDay = CONTEXT.events.map((event) => ({ ...event, allDay: event.fixed === true }))
    expect(
      withExpect({ noOverlapWithFixed: true }, { context: { ...CONTEXT, events: allDay } }).success,
    ).toBe(true)
  })

  it('refuses an end that is not after the start', () => {
    const backwards = CONTEXT.events.map((event) => ({ ...event, endAt: event.startAt }))
    expect(withExpect({}, { context: { ...CONTEXT, events: backwards } }).success).toBe(false)
  })

  it('leaves the context block the request sends unchanged by an end time', () => {
    const plain = evalCaseSchema.parse({
      id: 'a',
      userTurn: 'Hi',
      context: CONTEXT,
      expect: { tools: 'none' },
    })
    const ended = evalCaseSchema.parse({ ...plain, context: { ...CONTEXT, events: ENDED } })
    expect(renderCaseContext(ended.context)).toBe(renderCaseContext(plain.context))
  })
})

describe('byTitle: calls told apart by their title', () => {
  const READING = { title: 'read', assert: [{ path: 'date', equals: '2031-03-14' }] }
  const POTS = { title: 'pottery', assert: [{ path: 'date', equals: '2031-03-15' }] }

  function withHabits(block: Record<string, unknown>) {
    return withExpect({ tools: ['proposeHabit'], args: { proposeHabit: block } })
  }

  it('takes one entry per call, and stays out of a case that has none', () => {
    const parsed = withHabits({ calls: 2, byTitle: [READING, POTS] })
    expect(parsed.data?.expect.args.proposeHabit).toEqual({
      calls: 2,
      assert: [],
      byTitle: [READING, POTS],
    })
    expect(withHabits({ calls: 1 }).data?.expect.args.proposeHabit).toEqual({
      calls: 1,
      assert: [],
    })
  })

  it.each([
    ['no call count', { byTitle: [READING, POTS] }],
    ['a count that differs from the entries', { calls: 3, byTitle: [READING, POTS] }],
    ['a single entry, which plain assert covers', { calls: 1, byTitle: [READING] }],
    ['an entry with no title', { calls: 2, byTitle: [READING, { ...POTS, title: '' }] }],
    ['an entry that asserts nothing', { calls: 2, byTitle: [READING, { ...POTS, assert: [] }] }],
    ['an unknown key', { calls: 2, byTitle: [READING, { ...POTS, call: 2 }] }],
  ])('refuses %s', (_, block) => {
    expect(withHabits(block).success).toBe(false)
  })

  it('holds its event ids to the context too', () => {
    const naming = (eventId: string) => ({
      calls: 2,
      byTitle: [READING, { title: 'pottery', assert: [{ path: 'eventId', eventId }] }],
    })
    expect(withHabits(naming(POTTERY)).success).toBe(true)
    expect(withHabits(naming('99999999-9999-4999-8999-999999999999')).success).toBe(false)
  })
})
