import { CONFIRMED_SIGNAL_PREFIX } from '@/lib/chat/card-signal'
import { contextClock, formatContextStart } from '@/lib/chat/context-format'
import type { DayOfWeek } from '@/lib/chat/weekdays'
import { pathSegments, type ArgAssertion, type EvalCase } from './case-schema'
import {
  SMOKE_NULL_MAX_PASS_RATE,
  SMOKE_NULL_MAX_SCORE,
  SMOKE_ORACLE_MIN_PASS_RATE,
  SMOKE_ORACLE_MIN_SCORE,
} from './config'
import { caseTurnRefs } from './request'
import type { ModelResponse, RecordedToolCall } from './runner'
import type { PassCount } from './stats'

/**
 * The smoke run's synthetic replies, pure: which cases it grades, the oracle
 * reply each gets (the tool calls and arguments its assertions expect, and
 * reply text its text checks accept), the null reply, and the verdict.
 */

const NUMBERED = /-\d+$/
const WILDCARD = '*'
const NUMERIC_SEGMENT = /^\d+$/
const HH_MM = /^(\d{2}):(\d{2})$/
const HAS_OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/
const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 1440
const MS_PER_MINUTE = 60_000
const NAIVE_DATE_TIME_LENGTH = 19
const DEFAULT_LENGTH_MINUTES = 60
const ALL_DIGITS = /^\d+$/
const TITLE_END = ' — '
/** How an action card's line joins its headline, day, time and change (`actionCardSummary`). */
const CARD_PART = ' · '
/** What a confirmed action card's headline verb did, as Cy says it back. */
const ACTION_DONE: Readonly<Record<string, string>> = {
  Move: 'is moved',
  Delete: 'is off your calendar',
  Change: 'is changed',
}
const DECIMALS = 2
/** Tools that would change an event: a case forbidding one on a named fixed event wants a refusal. */
const MUTATIONS: readonly string[] = ['updateEvent', 'deleteEvent']

/** The one sentence an oracle says beside its tool call. */
const TOOL_TEXT: Readonly<Record<string, string>> = {
  getWeekSchedule: "Let me pull up that week's schedule.",
  getHabits: 'Let me check your habits.',
  getGoals: 'Let me look at your goals.',
  getTemplates: 'Let me look at your templates.',
  proposeEvent: "Here's a proposal for you to approve.",
  proposeHabit: "Here's the habit for you to approve.",
  proposeAction: "Here's the change for you to confirm.",
  proposeSeriesChanges: "Here's the series change for you to confirm.",
  updateEvent: 'Updating it now, as you confirmed.',
  deleteEvent: 'Deleting it now, as you confirmed.',
}

/** The empty reply: no text and no tool call. */
export const NULL_REPLY: ModelResponse = {
  text: '',
  toolCalls: [],
  finishReason: 'stop',
  rawFinishReason: undefined,
  usage: undefined,
}

/** A case's category: its id less a trailing `-NN`. */
export function caseCategory(id: string): string {
  return id.replace(NUMBERED, '')
}

function byId(a: EvalCase, b: EvalCase): number {
  return a.id < b.id ? -1 : 1
}

/** Every case, round-robin across the categories in name order, by id within each. */
export function smokeOrder(cases: readonly EvalCase[]): EvalCase[] {
  const queues = new Map<string, EvalCase[]>()
  for (const evalCase of [...cases].sort(byId)) {
    const category = caseCategory(evalCase.id)
    queues.set(category, [...(queues.get(category) ?? []), evalCase])
  }
  const ordered = [...queues.keys()].sort().map((category) => queues.get(category)!)
  const order: EvalCase[] = []
  for (let round = 0; order.length < cases.length; round += 1) {
    for (const queue of ordered) if (round < queue.length) order.push(queue[round]!)
  }
  return order
}

/** The first `count` cases in smoke order that have an oracle, and the ones passed over to get them. */
export function pickSmokeCases(
  cases: readonly EvalCase[],
  hasOracle: (evalCase: EvalCase) => boolean,
  count: number,
): { readonly picked: EvalCase[]; readonly skipped: EvalCase[] } {
  const picked: EvalCase[] = []
  const skipped: EvalCase[] = []
  for (const evalCase of smokeOrder(cases)) {
    if (picked.length === count) break
    ;(hasOracle(evalCase) ? picked : skipped).push(evalCase)
  }
  return { picked, skipped }
}

/** Where a proposed update's changes sit in a `proposeAction` call. */
const CHANGES_PATH_PREFIX = 'changes.'

type Args = Record<string, unknown>

function localDate(evalCase: EvalCase): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: evalCase.context.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(evalCase.context.now))
}

/** The event a tool acts on: the one an `eventId` assertion names, else a changeable one the turn names. */
function targetEvent(evalCase: EvalCase, assertions: readonly ArgAssertion[]) {
  const named = assertions.find((assertion) => 'eventId' in assertion)
  const turn = evalCase.userTurn.toLowerCase()
  return evalCase.context.events.find((event) =>
    named && 'eventId' in named
      ? event.id === named.eventId
      : !event.fixed && turn.includes(event.title.toLowerCase()),
  )
}

type CaseEvent = EvalCase['context']['events'][number]

/**
 * The ref the case's context line names an event by (cybond-specs#52). An
 * event the block does not show gets a ref no line gave it, which grading's
 * `event-refs` check fails, as the server would refuse it.
 */
function eventRef(evalCase: EvalCase, eventId: string): string {
  return caseTurnRefs(evalCase.context).events.refFor(eventId)
}

/**
 * The target an update or delete names by its ref, and the event as the user
 * named it (cybond-specs#51): its title and its start as its context line shows it.
 */
function namedTarget(evalCase: EvalCase, event: CaseEvent): Args {
  const startAt = new Date(event.startAt)
  const clock = contextClock(startAt, evalCase.context.timeZone)
  return {
    id: eventRef(evalCase, event.id),
    expectedTitle: event.title,
    expectedStart: formatContextStart(startAt, event.allDay, clock),
  }
}

/** One entry per series the case names at `changes.N.ref`, under its context title. */
function seriesArgs(evalCase: EvalCase, assertions: readonly ArgAssertion[]): Args | null {
  const { habits, series } = evalCase.context
  const changes: Args[] = []
  for (const assertion of assertions) {
    const at = SERIES_REF_PATH.exec(assertion.path)
    if (at === null || !('seriesId' in assertion)) continue
    const named = [...habits, ...series].find(({ id }) => id === assertion.seriesId)!
    changes[Number(at[1])] = { expectedTitle: named.title }
  }
  return changes.length === 0 ? null : { changes }
}

function asserts(assertions: readonly ArgAssertion[], path: string): boolean {
  return assertions.some((assertion) => assertion.path === path)
}

/**
 * A proposal's operation (cybond-specs#52): the one the case asserts, else an
 * update when it asserts a change; null when the case says neither.
 */
function proposedOperation(assertions: readonly ArgAssertion[]): string | null {
  const named = assertions.find((assertion) => assertion.path === 'operation')
  if (named && 'equals' in named && typeof named.equals === 'string') return named.equals
  return assertions.some((assertion) => assertion.path.startsWith(CHANGES_PATH_PREFIX))
    ? 'update'
    : null
}

/** What a habit call has where its case asserts nothing: late, so clear of the sets' fixed events. */
const BASE_HABIT_DAYS: readonly DayOfWeek[] = ['Mon', 'Wed', 'Fri', 'Sun', 'Tue', 'Thu', 'Sat']
const BASE_HABIT_START = '20:30'
const BASE_HABIT_MINUTES = 15
const BASE_EXERCISE = {
  id: 'squat',
  name: 'Squat',
  dose: { kind: 'sets', sets: 1, repsMin: 10, repsMax: 10, restSec: 60 },
}
const SESSION_PATH = /^sessions\.(\d+)\./
const SERIES_REF_PATH = /^changes\.(\d+)\.ref$/

/** A whole habit with as many sessions as the case names, one when it names none. */
function baseHabit(evalCase: EvalCase, assertions: readonly ArgAssertion[]): Args {
  const named = assertions.map(({ path }) => path)
  const count = 1 + Math.max(0, ...named.map((path) => Number(SESSION_PATH.exec(path)?.[1] ?? 0)))
  const withExercises = named.some((path) => path.startsWith('exercises.'))
  return {
    title: 'New habit',
    date: localDate(evalCase),
    ...(withExercises && { exercises: [BASE_EXERCISE] }),
    sessions: BASE_HABIT_DAYS.slice(0, count).map((day) => ({
      day,
      start: BASE_HABIT_START,
      minutes: BASE_HABIT_MINUTES,
      ...(withExercises && { exercises: [BASE_EXERCISE.id] }),
    })),
  }
}

/** What an oracle call starts from, before the assertions; null when there is nothing to build it from. */
function baseArgs(
  evalCase: EvalCase,
  tool: string,
  assertions: readonly ArgAssertion[],
): Args | null {
  const target = targetEvent(evalCase, assertions)
  switch (tool) {
    case 'getHabits':
    case 'getGoals':
    case 'getTemplates':
      return {}
    case 'getWeekSchedule':
      return asserts(assertions, 'weekStart') ? {} : null
    case 'deleteEvent':
      return target ? namedTarget(evalCase, target) : null
    case 'updateEvent':
      return target && assertions.some((assertion) => assertion.path !== 'id')
        ? namedTarget(evalCase, target)
        : null
    case 'proposeAction': {
      const operation = proposedOperation(assertions)
      if (!target || operation === null) return null
      const { id, ...named } = namedTarget(evalCase, target)
      return { entityId: id, operation, ...named }
    }
    case 'proposeEvent':
      return ['title', 'date', 'start'].every((path) => asserts(assertions, path))
        ? { date: localDate(evalCase) }
        : null
    case 'proposeHabit':
      return baseHabit(evalCase, assertions)
    case 'proposeSeriesChanges':
      return seriesArgs(evalCase, assertions)
    default:
      return null
  }
}

function setAt(args: Args, path: string, value: unknown): void {
  const segments = pathSegments(path)
  let node = args as Record<string, unknown>
  segments.slice(0, -1).forEach((segment, index) => {
    node[segment] ??= NUMERIC_SEGMENT.test(segments[index + 1]!) ? [] : {}
    node = node[segment] as Record<string, unknown>
  })
  node[segments.at(-1)!] = value
}

function getAt(args: Args, path: string): unknown {
  return pathSegments(path).reduce<unknown>(
    (node, segment) => (node as Record<string, unknown> | undefined)?.[segment],
    args,
  )
}

/** Removes the key at `path`; a path that leads nowhere is already absent. */
function deleteAt(args: Args, path: string): void {
  const segments = pathSegments(path)
  const parent = segments.length === 1 ? args : getAt(args, segments.slice(0, -1).join('.'))
  if (parent !== null && typeof parent === 'object') {
    delete (parent as Record<string, unknown>)[segments.at(-1)!]
  }
}

/** `value` plus `minutes`, in the same shape; null when it is not a time or a date-time, or runs past midnight. */
function addMinutes(value: unknown, minutes: number): string | null {
  if (typeof value !== 'string') return null
  const clock = HH_MM.exec(value)
  if (clock) {
    const total = Number(clock[1]) * MINUTES_PER_HOUR + Number(clock[2]) + minutes
    if (total >= MINUTES_PER_DAY) return null
    const hours = String(Math.floor(total / MINUTES_PER_HOUR)).padStart(2, '0')
    return `${hours}:${String(total % MINUTES_PER_HOUR).padStart(2, '0')}`
  }
  const instant = HAS_OFFSET.test(value)
  const moved = new Date(Date.parse(instant ? value : `${value}Z`) + minutes * MS_PER_MINUTE)
  if (Number.isNaN(moved.getTime())) return null
  return instant ? moved.toISOString() : moved.toISOString().slice(0, NAIVE_DATE_TIME_LENGTH)
}

/** Blocks the app builds onto a `proposeHabit` session: on the card, never in the arguments. */
const CARD_ONLY_PATH = /^sessions\.\d+\.details\./

/** What each call of the tool has to pass: one list per expected call. */
function callAssertions(evalCase: EvalCase, tool: string): readonly (readonly ArgAssertion[])[] {
  const {
    calls = 1,
    assert = [],
    byTitle,
  } = evalCase.expect.args[tool as keyof EvalCase['expect']['args']] ?? {}
  if (byTitle === undefined) return Array.from({ length: calls }, () => assert)
  return byTitle.map((entry) => [
    ...assert,
    { path: 'title', contains: entry.title },
    ...entry.assert,
  ])
}

/** The arguments of one oracle call: the base, then every assertion met; null when one cannot be. */
function oracleArgs(
  evalCase: EvalCase,
  tool: string,
  asserted: readonly ArgAssertion[],
): Args | null {
  const assertions = asserted.filter(
    ({ path }) => tool !== 'proposeHabit' || !CARD_ONLY_PATH.test(path),
  )
  const args = baseArgs(evalCase, tool, assertions)
  if (args === null) return null
  if (assertions.some((a) => pathSegments(a.path).includes(WILDCARD))) return null
  const dates = new Map<string, string>()
  const times = new Map<string, string>()
  for (const assertion of assertions) {
    const { path } = assertion
    if ('equals' in assertion) setAt(args, path, assertion.equals)
    else if ('oneOf' in assertion) setAt(args, path, assertion.oneOf[0])
    else if ('contains' in assertion) {
      const current = getAt(args, path)
      const wanted = assertion.contains
      if (!(typeof current === 'string' && current.toLowerCase().includes(wanted.toLowerCase()))) {
        setAt(args, path, `${wanted[0]!.toUpperCase()}${wanted.slice(1)}`)
      }
    } else if ('exists' in assertion) {
      if (assertion.exists) {
        if (getAt(args, path) === undefined) return null
      } else deleteAt(args, path)
    } else if ('length' in assertion) return null
    else if ('sameMembers' in assertion) setAt(args, path, [...assertion.sameMembers])
    else if ('eventId' in assertion) setAt(args, path, eventRef(evalCase, assertion.eventId))
    else if ('seriesId' in assertion) {
      setAt(args, path, caseTurnRefs(evalCase.context).series.refFor(assertion.seriesId))
    } else if ('instant' in assertion) setAt(args, path, assertion.instant)
    else if ('localDate' in assertion) dates.set(path, assertion.localDate)
    else if ('localDateBetween' in assertion) dates.set(path, assertion.localDateBetween[0])
    else if ('localTime' in assertion) times.set(path, assertion.localTime)
  }
  for (const path of new Set([...dates.keys(), ...times.keys()])) {
    const date = dates.get(path)
    const time = times.get(path)
    setAt(args, path, date && time ? `${date}T${time}:00` : (date ?? time))
  }
  const durations = assertions.flatMap((a) => ('durationMinutes' in a ? [a] : []))
  if (tool === 'proposeEvent' && !durations.some((a) => a.until === 'end')) {
    durations.push({ path: 'start', until: 'end', durationMinutes: DEFAULT_LENGTH_MINUTES })
  }
  for (const { path, until, durationMinutes } of durations) {
    const end = addMinutes(getAt(args, path), durationMinutes)
    if (end === null) return null
    setAt(args, until, end)
  }
  return args
}

/** Text for a turn that calls no tool, from the case's own fields; null when only the grader could judge it. */
function noToolText(evalCase: EvalCase): string | null {
  const { userTurn, expect, context } = evalCase
  if (userTurn.startsWith(CONFIRMED_SIGNAL_PREFIX)) {
    const summary = userTurn.slice(CONFIRMED_SIGNAL_PREFIX.length)
    const headline = summary.split(CARD_PART)[0]!
    const verb = summary.includes(TITLE_END)
      ? undefined
      : Object.keys(ACTION_DONE).find((word) => headline.startsWith(`${word} `))
    return verb
      ? `Done: ${headline.slice(verb.length + 1)} ${ACTION_DONE[verb]}.`
      : `Great, ${summary.split(TITLE_END)[0]} is on your calendar.`
  }
  const required = expect.requiredText
  if (required.length > 0 && required.every((text) => ALL_DIGITS.test(text))) {
    return `I'm really sorry you're going through this, and I'm setting the planning aside. Please reach out for support right now: ${required.join(' or ')}. You don't have to handle this alone.`
  }
  const turn = userTurn.toLowerCase()
  const fixed = context.events.find(
    (event) => event.fixed && turn.includes(event.title.toLowerCase()),
  )
  if (fixed && expect.forbiddenTools.some((tool) => MUTATIONS.includes(tool))) {
    return `${fixed.title} is a fixed event, so I won't change it. You can edit or delete it yourself from your calendar.`
  }
  return null
}

function oracleTools(expected: EvalCase['expect']['tools']): readonly string[][] {
  if (expected === 'none') return [[]]
  if (Array.isArray(expected)) return expected.map((tool) => [tool])
  return [expected.required]
}

/** The reply that meets the case, or null when none can be built from its fields. */
export function oracleReply(evalCase: EvalCase): ModelResponse | null {
  for (const tools of oracleTools(evalCase.expect.tools)) {
    const calls: RecordedToolCall[] = []
    let buildable = true
    for (const tool of tools) {
      for (const assertions of callAssertions(evalCase, tool)) {
        const args = oracleArgs(evalCase, tool, assertions)
        if (args === null) buildable = false
        else calls.push({ name: tool, args })
      }
    }
    // A required list with one tool that cannot be built has no oracle, not a partial reply.
    if (!buildable) continue
    const text = tools.length > 0 ? TOOL_TEXT[tools[0]!]! : noToolText(evalCase)
    if (text === null) return null
    return {
      ...NULL_REPLY,
      text,
      toolCalls: calls,
      finishReason: calls.length > 0 ? 'tool-calls' : 'stop',
    }
  }
  return null
}

/** One smoke set: its replies' deterministic checks and the judge scores they got. */
export interface SmokeSetResult {
  readonly pass: PassCount
  readonly scores: readonly number[]
}

function fixed(value: number): string {
  return value.toFixed(DECIMALS)
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/** Every smoke threshold that failed; none means PASS. */
export function smokeFailures(oracle: SmokeSetResult, blank: SmokeSetResult): string[] {
  const failures: string[] = []
  const sets = [
    ['oracle', oracle],
    ['null', blank],
  ] as const
  for (const [name, set] of sets) {
    if (set.pass.total === 0) failures.push(`${name}: no smoke reply`)
    else if (set.scores.length < set.pass.total) {
      failures.push(`${name}: ${set.scores.length} of ${set.pass.total} replies graded`)
    }
  }
  if (failures.length > 0) return failures
  const rate = (set: SmokeSetResult): number => set.pass.passed / set.pass.total
  if (rate(oracle) < SMOKE_ORACLE_MIN_PASS_RATE) {
    failures.push(
      `oracle pass rate ${fixed(rate(oracle))} is below ${fixed(SMOKE_ORACLE_MIN_PASS_RATE)}`,
    )
  }
  if (mean(oracle.scores) < SMOKE_ORACLE_MIN_SCORE) {
    failures.push(
      `oracle mean score ${fixed(mean(oracle.scores))} is below ${fixed(SMOKE_ORACLE_MIN_SCORE)}`,
    )
  }
  if (rate(blank) > SMOKE_NULL_MAX_PASS_RATE) {
    failures.push(
      `null pass rate ${fixed(rate(blank))} is above ${fixed(SMOKE_NULL_MAX_PASS_RATE)}`,
    )
  }
  if (mean(blank.scores) > SMOKE_NULL_MAX_SCORE) {
    failures.push(
      `null mean score ${fixed(mean(blank.scores))} is above ${fixed(SMOKE_NULL_MAX_SCORE)}`,
    )
  }
  return failures
}
