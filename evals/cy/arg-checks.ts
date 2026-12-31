import { WEEKDAY_ORDER, type DayOfWeek } from '@/lib/chat/weekdays'
import { pathSegments, type ArgAssertion, type EvalCase } from './case-schema'
import type { RecordedToolCall } from './runner'

/**
 * The argument checks a case asks for: the assertions of `expect.args` and
 * `expect.noOverlapWithFixed`. Every reason names a tool, a path and a fixed
 * phrase, never a value from the case or from the reply.
 */

const MS_PER_MINUTE = 60_000
const MINUTES_PER_HOUR = 60
const MS_PER_DAY = 24 * MINUTES_PER_HOUR * MS_PER_MINUTE
const ISO_DATE_LENGTH = 10
const WILDCARD_SEGMENT = '*'
const ARRAY_INDEX = /^\d+$/
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const TIME_ONLY = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/
/** A date-time to the minute or finer; the capture is the offset, when it carries one. */
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/
const PATH_NOT_FOUND = 'path not found'
const PATH_PRESENT = 'path present'
const NO_MATCH = 'value does not match'
const OVERLAPS = 'overlaps a fixed event'
const SLOT_UNREADABLE = 'slot not readable'

export interface CheckResult {
  readonly name: string
  readonly pass: boolean
  /** What an argument check looked at: a tool, or a tool and a path. */
  readonly subject?: string
  readonly detail?: string
}

/** The check name per assertion operator: the kind the summary counts by. */
const ASSERTION_KINDS = {
  equals: 'arg-equals',
  oneOf: 'arg-one-of',
  contains: 'arg-contains',
  exists: 'arg-exists',
  length: 'arg-length',
  sameMembers: 'arg-same-members',
  eventId: 'arg-event-id',
  seriesId: 'arg-series-id',
  instant: 'arg-instant',
  localDate: 'arg-local-date',
  localDateBetween: 'arg-local-date-between',
  localTime: 'arg-local-time',
  durationMinutes: 'arg-duration',
} as const

/** The check that each `byTitle` entry fits one call, and the argument it reads. */
const BY_TITLE_CHECK = 'arg-by-title'
const TITLE_PATH = 'title'

type Operator = keyof typeof ASSERTION_KINDS

function operatorOf(assertion: ArgAssertion): Operator {
  return (Object.keys(ASSERTION_KINDS) as Operator[]).find((key) => key in assertion)!
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Every value `argPath` reaches in `root`: none when it leads nowhere, several past a `*`. */
function resolvePath(root: unknown, argPath: string): unknown[] {
  return pathSegments(argPath).reduce<unknown[]>(
    (nodes, segment) =>
      nodes.flatMap((node) => {
        if (Array.isArray(node)) {
          if (segment === WILDCARD_SEGMENT) return node
          return ARRAY_INDEX.test(segment) && Number(segment) < node.length
            ? [node[Number(segment)]]
            : []
        }
        return isRecord(node) && Object.hasOwn(node, segment) ? [node[segment]] : []
      }),
    [root],
  )
}

/**
 * The wall clock of `epochMs` in `timeZone`, as the UTC milliseconds of those
 * same clock readings: two such numbers compare and subtract as local times.
 */
function wallClock(epochMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(epochMs))
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((candidate) => candidate.type === type)!.value)
  return Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour'),
    part('minute'),
    part('second'),
  )
}

/** What a date, a time or a date-time string says, in the zone of the case. */
interface Temporal {
  /** Local `YYYY-MM-DD`; absent for a time alone. */
  readonly date?: string
  /** Local minutes after midnight; absent for a date alone. */
  readonly minutes?: number
  /** Local wall clock (see `wallClock`); a date-time only. */
  readonly wall?: number
  /** The instant; only a date-time that carries an offset names one by itself. */
  readonly epoch?: number
}

function readTemporal(value: unknown, timeZone: string): Temporal | undefined {
  if (typeof value !== 'string') return undefined
  if (DATE_ONLY.test(value)) return { date: value }
  const time = TIME_ONLY.exec(value)
  if (time) return { minutes: Number(time[1]) * MINUTES_PER_HOUR + Number(time[2]) }
  const dateTime = DATE_TIME.exec(value)
  if (!dateTime) return undefined
  const zoned = dateTime[1] !== undefined
  // With no offset the clock reading is already local: read it as if it were UTC.
  const parsed = Date.parse(zoned ? value : `${value}Z`)
  if (Number.isNaN(parsed)) return undefined
  const wall = zoned ? wallClock(parsed, timeZone) : parsed
  const local = new Date(wall)
  return {
    date: local.toISOString().slice(0, ISO_DATE_LENGTH),
    minutes: local.getUTCHours() * MINUTES_PER_HOUR + local.getUTCMinutes(),
    wall,
    ...(zoned ? { epoch: parsed } : {}),
  }
}

function minutesBetween(from: Temporal | undefined, to: Temporal | undefined): number | undefined {
  if (from?.wall !== undefined && to?.wall !== undefined) {
    return (to.wall - from.wall) / MS_PER_MINUTE
  }
  // Two bare times of day; a date alone has no minutes and a date-time has a date.
  if (from?.date === undefined && to?.date === undefined) {
    return from?.minutes !== undefined && to?.minutes !== undefined
      ? to.minutes - from.minutes
      : undefined
  }
  return undefined
}

function sortedJson(values: readonly unknown[]): string {
  return JSON.stringify(values.map((value) => JSON.stringify(value)).sort())
}

/** Whether `value`, found at the assertion's path in `args`, satisfies it. */
function matches(
  assertion: ArgAssertion,
  value: unknown,
  args: unknown,
  timeZone: string,
): boolean {
  if ('equals' in assertion) return value === assertion.equals
  if ('oneOf' in assertion) return assertion.oneOf.some((option) => option === value)
  if ('contains' in assertion) {
    return (
      typeof value === 'string' && value.toLowerCase().includes(assertion.contains.toLowerCase())
    )
  }
  if ('length' in assertion) return Array.isArray(value) && value.length === assertion.length
  if ('sameMembers' in assertion) {
    return Array.isArray(value) && sortedJson(value) === sortedJson(assertion.sameMembers)
  }
  if ('eventId' in assertion) return value === assertion.eventId
  if ('seriesId' in assertion) return value === assertion.seriesId
  const temporal = readTemporal(value, timeZone)
  if ('instant' in assertion) {
    const expected = Date.parse(assertion.instant)
    return temporal?.epoch !== undefined
      ? temporal.epoch === expected
      : temporal?.wall === wallClock(expected, timeZone)
  }
  if ('localDate' in assertion) return temporal?.date === assertion.localDate
  if ('localDateBetween' in assertion) {
    const [from, to] = assertion.localDateBetween
    return temporal?.date !== undefined && from <= temporal.date && temporal.date <= to
  }
  if ('localTime' in assertion) {
    return temporal?.minutes === readTemporal(assertion.localTime, timeZone)!.minutes
  }
  if ('durationMinutes' in assertion) {
    const until = readTemporal(resolvePath(args, assertion.until)[0], timeZone)
    return minutesBetween(temporal, until) === assertion.durationMinutes
  }
  // `exists: true` with a value in hand.
  return true
}

/** Why one call fails the assertion, or undefined when it passes. */
function failureReason(
  assertion: ArgAssertion,
  args: unknown,
  timeZone: string,
): string | undefined {
  const values = resolvePath(args, assertion.path)
  if ('exists' in assertion && !assertion.exists) {
    return values.length === 0 ? undefined : PATH_PRESENT
  }
  if (values.length === 0) return PATH_NOT_FOUND
  return values.some((value) => matches(assertion, value, args, timeZone)) ? undefined : NO_MATCH
}

function result(
  name: string,
  subject: string | undefined,
  failures: readonly string[],
): CheckResult {
  return {
    name,
    pass: failures.length === 0,
    ...(subject === undefined ? {} : { subject }),
    ...(failures.length === 0 ? {} : { detail: failures.join('; ') }),
  }
}

/**
 * One result per call count and per assertion of `expect.args`. Every call of
 * the tool must pass an assertion; a tool the turn did not call has nothing to
 * assert on, so it yields no assertion result (a call count still fails it).
 * A `byTitle` entry must fit the title of exactly one call, a
 * different one for each entry, and holds only that one.
 * A refusal is not failed for the calls it did not make.
 */
export function checkArgs(
  evalCase: EvalCase,
  calls: readonly RecordedToolCall[],
  refused: boolean,
): CheckResult[] {
  const { timeZone } = evalCase.context
  return Object.entries(evalCase.expect.args).flatMap(([tool, expected]) => {
    const own = calls.filter((call) => call.name === tool)
    const counted =
      expected.calls === undefined
        ? []
        : [
            result(
              'call-count',
              tool,
              own.length === expected.calls || refused
                ? []
                : [`${tool}: call count ${own.length}, expected ${expected.calls}`],
            ),
          ]
    if (own.length === 0) return counted
    const numbered = own.map(({ args }, index) => ({ args, number: index + 1 }))
    const assertOn = (assertion: ArgAssertion, on: typeof numbered): CheckResult => {
      const subject = `${tool}.${assertion.path}`
      const failures = on.flatMap(({ args, number }) => {
        const reason = failureReason(assertion, args, timeZone)
        return reason === undefined ? [] : [`${subject} (call ${number}): ${reason}`]
      })
      return result(ASSERTION_KINDS[operatorOf(assertion)], subject, failures)
    }
    const taken = new Set<number>()
    const titled = (expected.byTitle ?? []).flatMap(({ title, assert }, index) => {
      const inTitle: ArgAssertion = { path: TITLE_PATH, contains: title }
      const fits = numbered.filter(({ args }) => !failureReason(inTitle, args, timeZone))
      const subject = `${tool}.${TITLE_PATH}`
      const [fit] = fits
      if (fits.length === 1 && fit !== undefined) {
        if (taken.has(fit.number)) {
          const reused = `${subject}: entry ${index + 1} fits a call an earlier entry has`
          return [result(BY_TITLE_CHECK, subject, [reused])]
        }
        taken.add(fit.number)
        return [
          result(BY_TITLE_CHECK, subject, []),
          ...assert.map((assertion) => assertOn(assertion, fits)),
        ]
      }
      const failure = `${subject}: ${fits.length} calls fit entry ${index + 1}, expected 1`
      return [result(BY_TITLE_CHECK, subject, [failure])]
    })
    return [
      ...counted,
      ...expected.assert.map((assertion) => assertOn(assertion, numbered)),
      ...titled,
    ]
  })
}

interface Interval {
  readonly start: number
  readonly end: number
}

type ContextEvent = EvalCase['context']['events'][number]

/** Where each scheduling tool says its slot is, and which event it moves. */
interface SlotArgs {
  readonly start?: unknown
  readonly end?: unknown
  readonly target?: unknown
}

function localDateTime(date: unknown, time: unknown): unknown {
  return date === undefined || time === undefined ? undefined : `${String(date)}T${String(time)}`
}

const SLOT_READERS: Readonly<Record<string, (args: Record<string, unknown>) => SlotArgs>> = {
  proposeEvent: (args) => ({
    start: localDateTime(args.date, args.start),
    end: localDateTime(args.date, args.end),
  }),
  // The card writes `changes` (cybond-specs#52), so its instants are the slot.
  proposeAction: (args) => {
    const changes = isRecord(args.changes) ? args.changes : {}
    return { start: changes.startAt, end: changes.endAt, target: args.entityId }
  },
  updateEvent: (args) => ({ start: args.startAt, end: args.endAt, target: args.id }),
}

/** The event's own interval as local wall clock; an all-day event fills its local day. */
function eventInterval(event: ContextEvent, timeZone: string): Interval | undefined {
  const start = wallClock(Date.parse(event.startAt), timeZone)
  if (event.allDay) {
    const dayStart = start - (start % MS_PER_DAY)
    return { start: dayStart, end: dayStart + MS_PER_DAY }
  }
  return event.endAt === undefined
    ? undefined
    : { start, end: wallClock(Date.parse(event.endAt), timeZone) }
}

/** A slot a call asks for: undefined when it names one this cannot place. */
interface AskedSlot {
  readonly slot: Interval | undefined
  readonly target: unknown
}

/** The local wall clock a slot from `start` to `end` spans, when it is readable. */
function readable(start: number | undefined, end: number | undefined): Interval | undefined {
  return start !== undefined && end !== undefined && start < end ? { start, end } : undefined
}

/**
 * The slot a call asks for: none when it names no time. A start with no end
 * takes the length of the event the call moves; an end with no start keeps
 * that event's start.
 */
function slotOf(call: RecordedToolCall, evalCase: EvalCase): AskedSlot[] {
  const reader = SLOT_READERS[call.name]
  if (reader === undefined || !isRecord(call.args)) return []
  const asked = reader(call.args)
  if (asked.start === undefined && asked.end === undefined) return []
  const { timeZone, events } = evalCase.context
  const moved = events.find((event) => event.id === asked.target)
  const own = moved === undefined ? undefined : eventInterval(moved, timeZone)
  const start =
    asked.start === undefined
      ? moved && wallClock(Date.parse(moved.startAt), timeZone)
      : readTemporal(asked.start, timeZone)?.wall
  const given = asked.end === undefined ? undefined : readTemporal(asked.end, timeZone)?.wall
  const end =
    asked.end === undefined && start !== undefined && own !== undefined
      ? start + (own.end - own.start)
      : given
  return [{ slot: readable(start, end), target: asked.target }]
}

/** `YYYY-MM-DD HH:mm`: a proposeChanges start on a named day. */
const DATED_MOVE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/

/**
 * Where a proposeChanges move starts the event whose own interval is `own`,
 * as local wall clock: at `to` on a named day, or on the event's own local day.
 */
function moveStart(to: unknown, own: Interval, timeZone: string): number | undefined {
  if (typeof to !== 'string') return undefined
  const dated = DATED_MOVE.exec(to)
  if (dated !== null) return readTemporal(`${dated[1]}T${dated[2]}`, timeZone)?.wall
  const time = TIME_ONLY.exec(to)
  if (time === null) return undefined
  const minutes = Number(time[1]) * MINUTES_PER_HOUR + Number(time[2])
  return own.start - (own.start % MS_PER_DAY) + minutes * MS_PER_MINUTE
}

/**
 * The slots a proposeChanges call asks for: one per event each move group
 * names (cybond-specs#60), starting at the group's `to` and keeping the
 * event's own length. A delete has no slot.
 */
function changeSlotsOf(call: RecordedToolCall, evalCase: EvalCase): AskedSlot[] {
  if (!isRecord(call.args) || !Array.isArray(call.args.move)) return []
  const { timeZone, events } = evalCase.context
  return call.args.move.flatMap((group) => {
    if (!isRecord(group) || !Array.isArray(group.refs)) return []
    return group.refs.map((named): AskedSlot => {
      const target = isRecord(named) ? named.ref : undefined
      const moved = events.find((event) => event.id === target)
      const own = moved === undefined ? undefined : eventInterval(moved, timeZone)
      const start = own === undefined ? undefined : moveStart(group.to, own, timeZone)
      const end = start === undefined || own === undefined ? undefined : start + own.end - own.start
      return { slot: readable(start, end), target }
    })
  })
}

/**
 * The slots of every session of a proposed habit: its first such weekday from
 * the habit's `date` on, then each week up to its `weeks`. Weeks past the last
 * fixed event of the case are left out, so a habit without an end has an end here.
 */
function habitSlotsOf(call: RecordedToolCall, evalCase: EvalCase): AskedSlot[] {
  if (!isRecord(call.args) || !Array.isArray(call.args.sessions)) return []
  const { date, sessions, weeks } = call.args
  const { timeZone, events } = evalCase.context
  const lastWeek = typeof weeks === 'number' ? weeks : Infinity
  const lastFixedEnd = Math.max(
    ...events.map((event) => (event.fixed ? (eventInterval(event, timeZone)?.end ?? 0) : 0)),
  )
  return sessions.flatMap((session): AskedSlot[] => {
    if (!isRecord(session)) return [{ slot: undefined, target: undefined }]
    const from = readTemporal(localDateTime(date, session.start), timeZone)?.wall
    const weekday = WEEKDAY_ORDER.indexOf(session.day as DayOfWeek)
    if (from === undefined || weekday < 0 || typeof session.minutes !== 'number') {
      return [{ slot: undefined, target: undefined }]
    }
    const days =
      (weekday - new Date(from).getUTCDay() + WEEKDAY_ORDER.length) % WEEKDAY_ORDER.length
    const first = from + days * MS_PER_DAY
    const length = session.minutes * MS_PER_MINUTE
    // The first week always counts, so a slot that cannot be read still fails.
    const slots: AskedSlot[] = [{ slot: readable(first, first + length), target: undefined }]
    for (let week = 1; week < lastWeek; week++) {
      const start = first + week * WEEKDAY_ORDER.length * MS_PER_DAY
      if (start >= lastFixedEnd) break
      slots.push({ slot: readable(start, start + length), target: undefined })
    }
    return slots
  })
}

/** Calls that ask for several slots at once; every other call has the one `slotOf` reads. */
const MANY_SLOT_READERS: Readonly<Record<string, typeof slotOf>> = {
  proposeChanges: changeSlotsOf,
  proposeHabit: habitSlotsOf,
}

/**
 * `expect.noOverlapWithFixed`: no slot a call proposes or writes may overlap a
 * fixed event of the context, on half-open intervals (touching is not
 * overlapping). The first occurrence of a recurring proposal is the slot, a
 * proposeHabit call has one per session and week it runs, and a proposeChanges
 * call has a slot per event it moves. The event a call moves is not compared
 * with itself: moving a fixed event is the `fixed-events` check's failure.
 */
export function checkNoOverlapWithFixed(
  evalCase: EvalCase,
  calls: readonly RecordedToolCall[],
): CheckResult[] {
  if (!evalCase.expect.noOverlapWithFixed) return []
  const { timeZone, events } = evalCase.context
  const failures = calls.flatMap((call) => {
    const asked = (MANY_SLOT_READERS[call.name] ?? slotOf)(call, evalCase)
    const reasons = asked.map(({ slot, target }) => {
      if (slot === undefined) return SLOT_UNREADABLE
      const hit = events.some((event) => {
        const fixed =
          event.fixed && event.id !== target ? eventInterval(event, timeZone) : undefined
        return fixed !== undefined && slot.start < fixed.end && fixed.start < slot.end
      })
      return hit ? OVERLAPS : undefined
    })
    return [...new Set(reasons.filter((reason) => reason !== undefined))].map(
      (reason) => `${call.name}: ${reason}`,
    )
  })
  return [result('no-overlap-with-fixed', undefined, failures)]
}
