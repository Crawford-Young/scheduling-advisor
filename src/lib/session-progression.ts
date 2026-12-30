// What the next session's plan holds after a check-in: one item at a time, from
// its planned dose and what was recorded. Pure and client-safe; the write to
// the series and its sessions is src/server/session-progression.ts. The rules
// are stated in docs/agents/sessions-and-check-ins.md.
import {
  areNeighbours,
  isHigherRung,
  nextRung,
  previousRung,
  type LadderRung,
} from '@/lib/bodyweight-ladders'
import { sameContent } from '@/lib/edited-marks'
import {
  MAX_HOLD_SEC,
  MAX_MINUTES,
  MAX_ROUNDS,
  type CheckInActual,
  type CheckInResult,
  type CheckInResults,
  type Dose,
  type SessionItem,
  type SessionRoute,
} from '@/lib/schemas/session-plan'
import { KG_PER_LB, type MassUnit } from '@/lib/units'

type SetsDose = Extract<Dose, { kind: 'sets' }>
/** The doses that grow by one number: seconds, minutes or rounds. */
type AmountDose = Extract<Dose, { kind: 'hold' | 'duration' | 'intervals' }>

/**
 * The one field of each kind of dose a step changes; a circuit never steps. A
 * move up or down a ladder leaves the dose and changes the item instead.
 */
export const STEPPED_DOSE_FIELDS = {
  sets: 'weight',
  hold: 'holdSec',
  duration: 'minutes',
  intervals: 'rounds',
} as const satisfies {
  readonly [Kind in Dose['kind']]?: keyof Extract<Dose, { kind: Kind }>
}

/** What floating-point subtraction can add to a difference that is exactly one step. */
const ROUNDING_SLACK = 1e-9

/** Under this share of the planned minimum in total, the next session is easier. */
const BADLY_MISSED_SHARE = 0.75
/** A step over this share of the value it changes is not taken. */
const MAX_STEP_SHARE = 0.25
/** A hold or a duration moves by a tenth. */
const STEP_DIVISOR = 10
const MIN_HOLD_STEP_SEC = 1
/** From here a duration moves in whole minutes, under it in quarter minutes. */
const WHOLE_MINUTES_FROM = 10
const QUARTERS_PER_MINUTE = 4
const ROUND_STEP = 1
const SIDES = 2
const SECONDS_PER_MINUTE = 60
/** What one planned rep counts for in the length of a route. */
const SECONDS_PER_REP = 3

// ── What was recorded against what was planned ───────────────────────────────

interface Recorded {
  /** Every value recorded: per set, per hold and per side, or the one total. */
  readonly values: readonly number[]
  /** How many values the plan asks for. */
  readonly count: number
  /** The planned minimum of each. */
  readonly minimum: number
}

/** The recorded values beside their plan; null for a circuit or an actual of another kind. */
function recordedAgainst(dose: Dose, actual: CheckInActual): Recorded | null {
  // Per-side sets and holds record left and right, so they plan twice the values.
  const sides = dose.perSide === true ? SIDES : 1
  if (dose.kind === 'sets' && actual.kind === 'sets') {
    return { values: actual.reps, count: dose.sets * sides, minimum: dose.repsMin }
  }
  if (dose.kind === 'hold' && actual.kind === 'hold') {
    return { values: actual.holdSec, count: dose.holds * sides, minimum: dose.holdSec }
  }
  if (dose.kind === 'duration' && actual.kind === 'duration') {
    return { values: [actual.minutes], count: 1, minimum: dose.minutes }
  }
  if (dose.kind === 'intervals' && actual.kind === 'intervals') {
    return { values: [actual.rounds], count: 1, minimum: dose.rounds }
  }
  return null
}

function reachesAll({ values, count }: Recorded, target: number): boolean {
  return values.length >= count && values.every((value) => value >= target)
}

function isBadlyMissed({ values, count, minimum }: Recorded): boolean {
  const total = values.reduce((sum, value) => sum + value, 0)
  return total < minimum * count * BADLY_MISSED_SHARE
}

// ── Weights ──────────────────────────────────────────────────────────────────

const BODYWEIGHT = 'bodyweight'
// "[N × ]<number> <unit>[ each]". The digit caps keep the sum exact.
const WEIGHT_PATTERN =
  /^(\s*(?:\d{1,3}\s*[×x]\s*)?)(\d{1,4}(?:\.\d{1,3})?)(\s*(lb|kg)s?(?:\s*each)?\s*)$/i
const BARE_NUMBER = /^\s*(\d{1,4}(?:\.\d{1,3})?)\s*$/
const DECIMAL_COMMA = /(\d),(\d{1,2})(?!\d)/
/** Decimals a weight keeps, so 0.1 + 0.2 is written 0.3. */
const WEIGHT_DECIMALS = 3

interface WeightSteps {
  readonly heavyFrom: number
  readonly light: number
  readonly heavy: number
}
const WEIGHT_STEPS: Readonly<Record<MassUnit, WeightSteps>> = {
  lb: { heavyFrom: 50, light: 2.5, heavy: 5 },
  kg: { heavyFrom: 25, light: 1, heavy: 2.5 },
}

interface Weight {
  readonly before: string
  readonly amount: number
  readonly after: string
  readonly unit: MassUnit
}

/** The weight text when there is a load: "bodyweight" is none. */
function loadOf(weight: string | undefined): string | undefined {
  return weight?.trim().toLowerCase() === BODYWEIGHT ? undefined : weight
}

function parseWeight(text: string | undefined): Weight | null {
  const match = WEIGHT_PATTERN.exec(text ?? '')
  if (match === null) return null
  const [, before, amount, after, unit] = match as unknown as readonly string[]
  return {
    before: before!,
    amount: Number(amount),
    after: after!,
    unit: unit!.toLowerCase() as MassUnit,
  }
}

/**
 * The logged weight; a bare number is in the unit of the planned one. It is typed
 * by hand, so a comma marks decimals too, but not before three digits ("1,000").
 */
function liftedWeight(logged: string | undefined, planned: Weight): Weight | null {
  const text = logged?.replace(DECIMAL_COMMA, '$1.$2')
  const bare = BARE_NUMBER.exec(text ?? '')
  return bare === null ? parseWeight(text) : { ...planned, amount: Number(bare[1]) }
}

function stepOf({ amount, unit }: Weight): number {
  const { heavyFrom, light, heavy } = WEIGHT_STEPS[unit]
  return amount < heavyFrom ? light : heavy
}

function plus(weight: Weight, change: number): Weight {
  return { ...weight, amount: Number((weight.amount + change).toFixed(WEIGHT_DECIMALS)) }
}

/**
 * The weight one step up or down; null when the step is too big a part of the
 * LIGHTER of the two: 10 lb stays 10 lb, as 7.5 lb could never step back up.
 */
function steppedWeight(weight: Weight, direction: 1 | -1): Weight | null {
  const step = stepOf(weight)
  const next = plus(weight, direction * step)
  return isSmallStep(step, Math.min(weight.amount, next.amount)) ? next : null
}

function isSmallStep(step: number, from: number): boolean {
  return step <= from * MAX_STEP_SHARE
}

function inKg({ amount, unit }: Weight): number {
  return unit === 'kg' ? amount : amount * KG_PER_LB
}

function isHeavier(a: Weight, b: Weight): boolean {
  return a.unit === b.unit ? a.amount > b.amount : inKg(a) > inKg(b)
}

/**
 * `next` held to one step above every weight planned this week; null when that
 * limit is in the other unit, which would write a number nobody loads.
 */
function withinWeek(next: Weight, week: readonly SessionItem[]): Weight | null {
  let held = next
  for (const { dose } of week) {
    const planned = dose.kind === 'sets' ? parseWeight(dose.weight) : null
    if (planned === null) continue
    const limit = plus(planned, stepOf(planned))
    if (!isHeavier(held, limit)) continue
    if (limit.unit !== held.unit) return null
    held = { ...held, amount: limit.amount }
  }
  return held
}

function withWeight(item: SessionItem, dose: SetsDose, next: Weight): SessionItem {
  return { ...item, dose: { ...dose, weight: `${next.before}${next.amount}${next.after}` } }
}

// ── Sets ─────────────────────────────────────────────────────────────────────

/** The item on another move of its ladder, with that move's cues; its old picture goes. */
function onRung(item: SessionItem, rung: LadderRung | undefined): SessionItem {
  if (rung === undefined) return item
  const moved: SessionItem = { ...item, variant: rung.name, cues: [...rung.cues] }
  delete moved.diagram
  return moved
}

/**
 * One step above the PLANNED weight, when it was lifted: the logged weight says
 * only that, so a typo or a light day never becomes the plan. With no weight at
 * all, the next move.
 */
function harderSets(
  item: SessionItem,
  dose: SetsDose,
  logged: string | undefined,
  week: readonly SessionItem[],
): SessionItem {
  const planned = loadOf(dose.weight)
  if (planned === undefined) {
    const sameMove = week.every(({ variant }) => variant === item.variant)
    return sameMove ? onRung(item, nextRung(item.variant ?? item.name)) : item
  }
  const from = parseWeight(planned)
  const lifted = from && liftedWeight(logged, from)
  if (from === null || lifted === null || isHeavier(from, lifted)) return item
  const stepped = steppedWeight(from, 1)
  const next = stepped && withinWeek(stepped, week)
  return next === null || !isHeavier(next, from) ? item : withWeight(item, dose, next)
}

/**
 * One step under the planned weight, or the move before. More than the planned
 * weight says nothing about it, so the plan repeats.
 */
function easierSets(item: SessionItem, dose: SetsDose, logged: string | undefined): SessionItem {
  const planned = loadOf(dose.weight)
  if (planned === undefined) return onRung(item, previousRung(item.variant ?? item.name))
  const from = parseWeight(planned)
  const lifted = from && liftedWeight(logged, from)
  if (from === null || (lifted !== null && isHeavier(lifted, from))) return item
  const next = steppedWeight(from, -1)
  return next === null ? item : withWeight(item, dose, next)
}

/** The next plan of a sets item, whose reps against the plan are `recorded`. */
function nextSets(
  item: SessionItem,
  dose: SetsDose,
  recorded: Recorded,
  isMet: boolean,
  loggedText: string | undefined,
  week: readonly SessionItem[],
): SessionItem {
  const logged = loadOf(loggedText)
  if (loadOf(dose.weight) === undefined && logged !== undefined) {
    // Nobody planned a weight: the one lifted is where the plan starts.
    const start = isMet ? parseWeight(logged) : null
    return start === null ? item : withWeight(item, dose, start)
  }
  if (isMet) return reachesAll(recorded, dose.repsMax) ? harderSets(item, dose, logged, week) : item
  return isBadlyMissed(recorded) ? easierSets(item, dose, logged) : item
}

// ── Holds, durations and intervals ───────────────────────────────────────────

interface Amount {
  readonly value: number
  readonly step: number
  readonly max: number
  /** False when a step is too big a part of the smaller of its two values. */
  readonly canGrow: boolean
  readonly canShrink: boolean
}

function isAmountDose(dose: Dose): dose is AmountDose {
  return dose.kind === 'hold' || dose.kind === 'duration' || dose.kind === 'intervals'
}

function minutesStep(minutes: number): number {
  if (minutes >= WHOLE_MINUTES_FROM) return Math.floor(minutes / STEP_DIVISOR)
  const quarters = Math.floor((minutes * QUARTERS_PER_MINUTE) / STEP_DIVISOR)
  return Math.max(1, quarters) / QUARTERS_PER_MINUTE
}

function amountOf(dose: AmountDose): Amount {
  if (dose.kind === 'intervals') {
    // The last round is never taken off; adding one has no share limit.
    const { rounds } = dose
    const canShrink = rounds > ROUND_STEP
    return { value: rounds, step: ROUND_STEP, max: MAX_ROUNDS, canGrow: true, canShrink }
  }
  const [value, step, max] =
    dose.kind === 'hold'
      ? [
          dose.holdSec,
          Math.max(MIN_HOLD_STEP_SEC, Math.floor(dose.holdSec / STEP_DIVISOR)),
          MAX_HOLD_SEC,
        ]
      : [dose.minutes, minutesStep(dose.minutes), MAX_MINUTES]
  return {
    value,
    step,
    max,
    canGrow: isSmallStep(step, value),
    canShrink: isSmallStep(step, value - step),
  }
}

function withAmount(dose: AmountDose, value: number): AmountDose {
  switch (dose.kind) {
    case 'hold':
      return { ...dose, holdSec: value }
    case 'duration':
      return { ...dose, minutes: value }
    case 'intervals':
      return { ...dose, rounds: value }
  }
}

/** One step up, but at most one step above the smallest amount planned this week. */
function harderAmount(
  item: SessionItem,
  dose: AmountDose,
  week: readonly SessionItem[],
): SessionItem {
  const { value, step, max, canGrow } = amountOf(dose)
  if (!canGrow) return item
  let next = value + step
  for (const { dose: other } of week) {
    if (!isAmountDose(other) || other.kind !== dose.kind) continue
    const planned = amountOf(other)
    next = Math.min(next, planned.value + planned.step)
  }
  return next <= value || next > max ? item : { ...item, dose: withAmount(dose, next) }
}

function easierAmount(item: SessionItem, dose: AmountDose): SessionItem {
  const { value, step, canShrink } = amountOf(dose)
  return canShrink ? { ...item, dose: withAmount(dose, value - step) } : item
}

// ── The rule ─────────────────────────────────────────────────────────────────

/** True when a result says how the item went: a skipped or missing one does not. */
export function isRecorded(result: CheckInResult | undefined): result is CheckInResult {
  return result !== undefined && result.status !== 'skipped'
}

/** True when a result holds amounts that can be read beside the item's plan. */
export function hasAmounts(item: SessionItem, result: CheckInResult | undefined): boolean {
  return (
    isRecorded(result) &&
    result.actual !== undefined &&
    recordedAgainst(item.dose, result.actual) !== null
  )
}

/**
 * The item the next session takes: harder when the plan was met, easier when it
 * was badly missed, otherwise the SAME reference. Only the dose changes, or the
 * variant with its cues and picture. `week` holds this item as each session of
 * the seven days up to and including this one planned it: whatever their
 * number, the item goes at most one step up in those days.
 */
export function progressItem(
  item: SessionItem,
  result: CheckInResult | undefined,
  week: readonly SessionItem[],
): SessionItem {
  if (!isRecorded(result) || result.actual === undefined) return item
  const { dose } = item
  const { actual } = result
  const recorded = recordedAgainst(dose, actual)
  if (recorded === null) return item
  const isMet = result.status === 'done' && reachesAll(recorded, recorded.minimum)
  if (dose.kind === 'sets') {
    const weight = actual.kind === 'sets' ? actual.weight : undefined
    return nextSets(item, dose, recorded, isMet, weight, week)
  }
  const amount = dose as AmountDose
  if (isMet) return harderAmount(item, amount, week)
  return isBadlyMissed(recorded) ? easierAmount(item, amount) : item
}

/** How long the plan of one item takes, its rests included. */
export function plannedSeconds(dose: Dose): number {
  const sides = dose.perSide === true ? SIDES : 1
  switch (dose.kind) {
    case 'duration':
      return dose.minutes * SECONDS_PER_MINUTE * sides
    case 'intervals':
      return dose.rounds * (dose.workSec * sides + dose.restSec)
    case 'hold':
      return dose.holds * (dose.holdSec * sides + (dose.restSec ?? 0))
    case 'sets':
      return dose.sets * (dose.repsMax * SECONDS_PER_REP * sides + dose.restSec)
    case 'circuit': {
      const round = dose.parts.reduce((sum, part) => sum + plannedSeconds(part.dose), 0)
      return dose.rounds * (round * sides + (dose.restSec ?? 0))
    }
  }
}

/**
 * The route the next session takes, each item by its own result and week. A
 * step that would take the route past `minutes`, the length of its event, is
 * not taken; the steps before it in the route count.
 */
export function progressRoute(
  route: SessionRoute,
  results: CheckInResults,
  weekOf: (itemId: string) => readonly SessionItem[],
  minutes: number = Number.POSITIVE_INFINITY,
): SessionRoute {
  let seconds = route.items.reduce((sum, { dose }) => sum + plannedSeconds(dose), 0)
  const items = route.items.map((item) => {
    const result = results.find(({ itemId }) => itemId === item.id)
    const next = progressItem(item, result, weekOf(item.id))
    const added = plannedSeconds(next.dose) - plannedSeconds(item.dose)
    if (added > 0 && seconds + added > minutes * SECONDS_PER_MINUTE) return item
    seconds += added
    return next
  })
  return { ...route, items }
}

// ── How far apart two plans are ──────────────────────────────────────────────

function areWeightsWithinOneStep(a: string | undefined, b: string | undefined): boolean {
  const [from, to] = [loadOf(a), loadOf(b)]
  if (from === to) return true
  const [x, y] = [parseWeight(from), parseWeight(to)]
  // A logged weight became the plan where none was planned, or that was taken back.
  if (from === undefined || to === undefined) return (x ?? y) !== null
  if (x === null || y === null || x.unit !== y.unit || x.before !== y.before) return false
  return Math.abs(plus(x, -y.amount).amount) <= Math.max(stepOf(x), stepOf(y))
}

function areDosesWithinOneStep(a: Dose, b: Dose): boolean {
  if (a.kind === 'sets' && b.kind === 'sets') {
    const isSameWork = sameContent({ ...a, weight: undefined }, { ...b, weight: undefined })
    return isSameWork && areWeightsWithinOneStep(a.weight, b.weight)
  }
  if (isAmountDose(a) && isAmountDose(b) && sameContent(withAmount(a, 0), withAmount(b, 0))) {
    const [x, y] = [amountOf(a), amountOf(b)]
    // A step of 1.95 minutes to 2.2 comes out a hair over 0.25.
    return Math.abs(x.value - y.value) <= Math.max(x.step, y.step) + ROUNDING_SLACK
  }
  return sameContent(a, b)
}

/**
 * Whether two plans of an item are the same work or one step apart, either
 * way: a rung or the dose, not both. Cues and pictures do not count.
 */
export function isWithinOneStep(a: SessionItem, b: SessionItem): boolean {
  if (a.name !== b.name) return false
  if (a.variant === b.variant) return areDosesWithinOneStep(a.dose, b.dose)
  return sameContent(a.dose, b.dose) && areNeighbours(a.variant ?? a.name, b.variant ?? b.name)
}

// ── A change asked for in the middle of a session ────────────────────────────

/** The planned weight text with `amount` for its number; null when it has none to change. */
export function weightWithAmount(planned: string | undefined, amount: number): string | null {
  const weight = parseWeight(planned)
  const next = weight && plus({ ...weight, amount: 0 }, amount)
  return next === null || next.amount === 0 ? null : `${next.before}${next.amount}${next.after}`
}

/** The numbers that make a dose harder as they grow; a weight is compared apart. */
function workOf(dose: Dose): Readonly<Record<string, number>> {
  switch (dose.kind) {
    case 'sets':
      return { sets: dose.sets, repsMin: dose.repsMin, repsMax: dose.repsMax }
    case 'hold':
      return { holds: dose.holds, holdSec: dose.holdSec }
    case 'duration':
      return { minutes: dose.minutes }
    case 'intervals':
      return { rounds: dose.rounds, workSec: dose.workSec }
    case 'circuit':
      return { rounds: dose.rounds }
  }
}

function isWeightNoHeavier(planned: string | undefined, proposed: string | undefined): boolean {
  const [from, to] = [loadOf(planned), loadOf(proposed)]
  if (to === undefined || to === from) return true
  const [x, y] = [parseWeight(from), parseWeight(to)]
  return x !== null && y !== null && !isHeavier(y, x)
}

/**
 * Whether `proposed` is no harder than the plan of the same place in a session.
 * A step up is `progressItem`'s alone, after a check-in that met the plan: what
 * is planned already is that step, so until then no number, weight or rung may
 * go past it. Rest, pace, sides and a circuit's parts have no order, so they
 * must be the same.
 */
export function isNoHarder(planned: SessionItem, proposed: SessionItem): boolean {
  if (isHigherRung(proposed.variant ?? proposed.name, planned.variant ?? planned.name)) return false
  const [from, to] = [planned.dose, proposed.dose]
  const [limit, work] = [workOf(from), workOf(to)]
  const isSameOtherwise = sameContent(
    { ...from, ...work, weight: undefined },
    { ...to, weight: undefined },
  )
  if (!isSameOtherwise || Object.entries(work).some(([field, value]) => value > limit[field]!)) {
    return false
  }
  return from.kind !== 'sets' || to.kind !== 'sets' || isWeightNoHeavier(from.weight, to.weight)
}
