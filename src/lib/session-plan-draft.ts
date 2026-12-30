import {
  MAX_CIRCUIT_PARTS,
  MAX_CUES,
  MAX_CUE_LENGTH,
  MAX_EFFORT_LENGTH,
  MAX_HOLDS,
  MAX_HOLD_SEC,
  MAX_INTERVAL_SEC,
  MAX_ITEMS_PER_ROUTE,
  MAX_MINUTES,
  MAX_NAME_LENGTH,
  MAX_REPS,
  MAX_REST_SEC,
  MAX_ROUNDS,
  MAX_SETS,
  MAX_VARIANT_LENGTH,
  MAX_WEIGHT_LENGTH,
  MIN_DOSE_MINUTES,
  type Dose,
  type SessionItem,
  type SessionRoute,
} from '@/lib/schemas/session-plan'
import { NOT_A_NUMBER, boxText, parseTypedNumber } from '@/lib/typed-number'

// The hand editor's draft of one route (cybond-specs#2). Pure and client-safe.
// Numbers stay strings while they are typed; `buildRoute` turns the drafts back
// into a route the schema accepts, or names the first field that stops it.

export type DoseKind = Dose['kind']
type CircuitDose = Extract<Dose, { kind: 'circuit' }>
export type CircuitPart = CircuitDose['parts'][number]
type PartDose = CircuitPart['dose']

/** Every field of every kind, so switching the type and back loses nothing. */
export interface DoseDraft {
  readonly kind: DoseKind
  readonly sets: string
  readonly repsMin: string
  readonly repsMax: string
  readonly holds: string
  readonly holdSec: string
  readonly minutes: string
  readonly rounds: string
  readonly workSec: string
  readonly restSec: string
  readonly weight: string
  readonly effort: string
  readonly workEffort: string
  readonly restEffort: string
  readonly perSide: boolean
}

export type DoseField = Exclude<keyof DoseDraft, 'kind' | 'perSide'>
export type PlanField = DoseField | 'name' | 'variant' | 'cues'

export interface PartDraft {
  readonly id: string
  readonly name: string
  /** One cue per line. */
  readonly cues: string
  readonly dose: DoseDraft
  /** The part this draft was made from; null for a new one. */
  readonly source: CircuitPart | null
}

export interface ExerciseDraft {
  readonly id: string
  readonly name: string
  readonly variant: string
  /** One cue per line. */
  readonly cues: string
  readonly dose: DoseDraft
  readonly parts: readonly PartDraft[]
  /** The exercise this draft was made from; null for a new or swapped one. */
  readonly source: SessionItem | null
}

export interface PlanDraftProblem {
  readonly itemId: string
  /** The circuit exercise at fault, or null for the exercise itself. */
  readonly partId: string | null
  readonly field: PlanField
  readonly message: string
}

interface BuiltRoute {
  readonly route: SessionRoute
}

interface RefusedRoute {
  readonly problem: PlanDraftProblem
}

export type RouteBuild = BuiltRoute | RefusedRoute

/** What a draft needs to know of its route. */
export type RouteHead = Pick<SessionRoute, 'id' | 'name'>

interface PlanSeed {
  readonly routes: readonly [RouteHead]
}

const FIRST_ROUTE_NAME = 'Main'

/** The fields each kind stores, in the order the editor shows them. */
export const DOSE_FIELDS: Readonly<Record<DoseKind, readonly DoseField[]>> = {
  sets: ['sets', 'repsMin', 'repsMax', 'restSec', 'weight'],
  hold: ['holds', 'holdSec', 'restSec'],
  duration: ['minutes', 'effort'],
  intervals: ['rounds', 'workSec', 'restSec', 'workEffort', 'restEffort'],
  circuit: ['rounds', 'restSec'],
}

/** What an empty field becomes when a kind that needs it is chosen. */
const KIND_DEFAULTS: Readonly<Record<DoseKind, Partial<Record<DoseField, string>>>> = {
  sets: { sets: '3', repsMin: '8', repsMax: '12', restSec: '60' },
  hold: { holds: '3', holdSec: '30' },
  duration: { minutes: '10' },
  intervals: { rounds: '8', workSec: '30', restSec: '60' },
  circuit: { rounds: '3' },
}

const EMPTY_DOSE: DoseDraft = {
  kind: 'sets',
  sets: '',
  repsMin: '',
  repsMax: '',
  holds: '',
  holdSec: '',
  minutes: '',
  rounds: '',
  workSec: '',
  restSec: '',
  weight: '',
  effort: '',
  workEffort: '',
  restEffort: '',
  perSide: false,
}

// ── Into a draft ──────────────────────────────────────────────────────────────

function linesOf(cues: readonly string[] | undefined): string {
  return (cues ?? []).join('\n')
}

function doseDraftOf(dose: Dose): DoseDraft {
  const stored: Partial<Record<DoseField, string | number>> = dose
  const typed = DOSE_FIELDS[dose.kind].map((field) => {
    const value = stored[field] ?? ''
    return [field, typeof value === 'number' ? boxText(value) : value]
  })
  return {
    ...EMPTY_DOSE,
    ...Object.fromEntries(typed),
    kind: dose.kind,
    perSide: dose.perSide === true,
  }
}

function partDraftOf(part: CircuitPart): PartDraft {
  return {
    id: part.id,
    name: part.name,
    cues: linesOf(part.cues),
    dose: doseDraftOf(part.dose),
    source: part,
  }
}

export function exerciseDraftOf(item: SessionItem): ExerciseDraft {
  return {
    id: item.id,
    name: item.name,
    variant: item.variant ?? '',
    cues: linesOf(item.cues),
    dose: doseDraftOf(item.dose),
    parts: item.dose.kind === 'circuit' ? item.dose.parts.map(partDraftOf) : [],
    source: item,
  }
}

/** The dose as another kind: typed values stay, and an empty field that kind needs is filled. */
export function withDoseKind(dose: DoseDraft, kind: DoseKind): DoseDraft {
  const filled = Object.entries(KIND_DEFAULTS[kind]).filter(
    ([field]) => dose[field as DoseField].trim() === '',
  )
  return { ...dose, ...Object.fromEntries(filled), kind }
}

export function blankExercise(): ExerciseDraft {
  return { ...blankPart(), variant: '', parts: [], source: null }
}

export function blankPart(): PartDraft {
  return {
    id: crypto.randomUUID(),
    name: '',
    cues: '',
    dose: withDoseKind(EMPTY_DOSE, 'sets'),
    source: null,
  }
}

/** Another exercise in the same place with the same dose. The new id keeps old results off it. */
export function swapExercise(draft: ExerciseDraft): ExerciseDraft {
  return { ...blankExercise(), dose: draft.dose, parts: draft.parts }
}

/** The start of a first plan: one route, no exercises yet. */
export function blankPlan(): PlanSeed {
  return { routes: [{ id: crypto.randomUUID(), name: FIRST_ROUTE_NAME }] }
}

// ── Untouched ─────────────────────────────────────────────────────────────────

/** Only the shown kind's fields count: a type switched and put back changed nothing. */
function isSameDose(a: DoseDraft, b: DoseDraft): boolean {
  return (
    a.kind === b.kind &&
    a.perSide === b.perSide &&
    DOSE_FIELDS[a.kind].every((field) => a[field] === b[field])
  )
}

function isSamePart(a: PartDraft, b: PartDraft): boolean {
  return a.name === b.name && a.cues === b.cues && isSameDose(a.dose, b.dose)
}

/** A circuit's parts are part of its dose. */
function isSameWholeDose(a: ExerciseDraft, b: ExerciseDraft): boolean {
  if (!isSameDose(a.dose, b.dose)) return false
  if (a.dose.kind !== 'circuit') return true
  return (
    a.parts.length === b.parts.length &&
    a.parts.every((part, index) => {
      const other = b.parts[index]
      return other !== undefined && part.id === other.id && isSamePart(part, other)
    })
  )
}

function isSameExercise(a: ExerciseDraft, b: ExerciseDraft): boolean {
  return a.name === b.name && a.variant === b.variant && a.cues === b.cues && isSameWholeDose(a, b)
}

// ── Back into a route ─────────────────────────────────────────────────────────

type Report = (field: PlanField, message: string) => void

interface Range {
  readonly label: string
  readonly min: number
  readonly max: number
}

type WholeField = Extract<
  DoseField,
  'sets' | 'repsMin' | 'repsMax' | 'holds' | 'holdSec' | 'rounds' | 'workSec' | 'restSec'
>

const WHOLE_RANGES: Readonly<Record<WholeField, Range>> = {
  sets: { label: 'Sets', min: 1, max: MAX_SETS },
  repsMin: { label: 'Lowest reps', min: 1, max: MAX_REPS },
  repsMax: { label: 'Highest reps', min: 1, max: MAX_REPS },
  holds: { label: 'Holds', min: 1, max: MAX_HOLDS },
  holdSec: { label: 'Hold seconds', min: 1, max: MAX_HOLD_SEC },
  rounds: { label: 'Rounds', min: 1, max: MAX_ROUNDS },
  workSec: { label: 'Work seconds', min: 1, max: MAX_INTERVAL_SEC },
  // The schema's two rest caps (between sets, between intervals): the smaller fits both.
  restSec: { label: 'Rest seconds', min: 0, max: Math.min(MAX_REST_SEC, MAX_INTERVAL_SEC) },
}

const WHOLE_NUMBER = /^\d+$/

interface OptionalRest {
  readonly restSec?: number
}

interface PerSide {
  readonly perSide?: true
}

/** Turns one exercise's (or part's) typed fields into stored ones, reporting what does not fit. */
class DoseReader {
  constructor(
    private readonly dose: DoseDraft,
    private readonly report: Report,
  ) {}

  whole(field: WholeField): number {
    const { label, min, max } = WHOLE_RANGES[field]
    const typed = this.dose[field].trim()
    const value = Number(typed)
    if (!WHOLE_NUMBER.test(typed) || value < min || value > max) {
      this.report(field, `${label} must be a whole number from ${min} to ${max}.`)
    }
    return value
  }

  minutes(): number {
    const parsed = parseTypedNumber(this.dose.minutes)
    const value = 'value' in parsed ? parsed.value : Number.NaN
    if ('error' in parsed && parsed.error !== NOT_A_NUMBER) {
      this.report('minutes', `${parsed.error}.`)
    } else if (!(value >= MIN_DOSE_MINUTES && value <= MAX_MINUTES)) {
      this.report('minutes', `Time must be from 1 second to ${MAX_MINUTES} minutes.`)
    }
    return value
  }

  optionalRest(): OptionalRest {
    return this.dose.restSec.trim() === '' ? {} : { restSec: this.whole('restSec') }
  }

  optionalText<F extends 'weight' | 'effort' | 'workEffort' | 'restEffort'>(
    field: F,
    label: string,
    max: number,
  ): Partial<Record<F, string>> {
    const text = shortText(this.dose[field], field, label, max, this.report)
    return text === '' ? {} : ({ [field]: text } as Record<F, string>)
  }

  perSide(): PerSide {
    return this.dose.perSide ? { perSide: true } : {}
  }
}

function shortText(
  typed: string,
  field: PlanField,
  label: string,
  max: number,
  report: Report,
): string {
  const text = typed.trim()
  if (text.length > max) report(field, `${label} can be at most ${max} characters.`)
  return text
}

function readName(typed: string, report: Report): string {
  const name = shortText(typed, 'name', 'The name', MAX_NAME_LENGTH, report)
  if (name === '') report('name', 'Give the exercise a name.')
  return name
}

function readCues(typed: string, report: Report): string[] {
  const cues = typed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (cues.length > MAX_CUES) report('cues', `An exercise can have at most ${MAX_CUES} cues.`)
  if (cues.some((cue) => cue.length > MAX_CUE_LENGTH)) {
    report('cues', `Each cue can be at most ${MAX_CUE_LENGTH} characters.`)
  }
  return cues
}

function readSets(read: DoseReader, report: Report): PartDose {
  const sets = read.whole('sets')
  const repsMin = read.whole('repsMin')
  const repsMax = read.whole('repsMax')
  if (repsMax < repsMin) report('repsMax', 'The highest reps must be at least the lowest.')
  return {
    kind: 'sets',
    sets,
    repsMin,
    repsMax,
    restSec: read.whole('restSec'),
    ...read.optionalText('weight', 'The weight', MAX_WEIGHT_LENGTH),
    ...read.perSide(),
  }
}

/** Any dose but a circuit, which only an exercise can have. */
function readPartDose(dose: DoseDraft, report: Report): PartDose {
  const read = new DoseReader(dose, report)
  switch (dose.kind) {
    case 'sets':
      return readSets(read, report)
    case 'hold':
      return {
        kind: 'hold',
        holds: read.whole('holds'),
        holdSec: read.whole('holdSec'),
        ...read.optionalRest(),
        ...read.perSide(),
      }
    case 'duration':
      return {
        kind: 'duration',
        minutes: read.minutes(),
        ...read.optionalText('effort', 'The effort', MAX_EFFORT_LENGTH),
        ...read.perSide(),
      }
    default:
      return {
        kind: 'intervals',
        rounds: read.whole('rounds'),
        workSec: read.whole('workSec'),
        restSec: read.whole('restSec'),
        ...read.optionalText('workEffort', 'The work effort', MAX_EFFORT_LENGTH),
        ...read.optionalText('restEffort', 'The rest effort', MAX_EFFORT_LENGTH),
        ...read.perSide(),
      }
  }
}

function buildPart(draft: PartDraft, report: Report): CircuitPart {
  const { source } = draft
  const stored = source === null ? null : partDraftOf(source)
  if (source !== null && stored !== null && isSamePart(draft, stored)) return source
  const name = readName(draft.name, report)
  const dose =
    source !== null && stored !== null && isSameDose(draft.dose, stored.dose)
      ? source.dose
      : readPartDose(draft.dose, report)
  const cues = readCues(draft.cues, report)
  return {
    id: draft.id,
    name,
    dose,
    ...(cues.length > 0 && { cues }),
    ...(source?.diagram !== undefined && { diagram: source.diagram }),
  }
}

type PartReport = (partId: string | null) => Report

function readParts(parts: readonly PartDraft[], reportOn: PartReport): CircuitDose['parts'] {
  if (parts.length === 0) reportOn(null)('name', 'A circuit needs at least one exercise.')
  if (parts.length > MAX_CIRCUIT_PARTS) {
    reportOn(null)('name', `A circuit can have at most ${MAX_CIRCUIT_PARTS} exercises.`)
  }
  return parts.map((part) => buildPart(part, reportOn(part.id))) as CircuitDose['parts']
}

/** An exercise's dose in two steps: its own fields now, a circuit's parts when asked. */
function readDose(draft: ExerciseDraft, reportOn: PartReport): () => Dose {
  const report = reportOn(null)
  if (draft.dose.kind !== 'circuit') {
    const dose = readPartDose(draft.dose, report)
    return () => dose
  }
  const read = new DoseReader(draft.dose, report)
  const own = { rounds: read.whole('rounds'), ...read.optionalRest(), ...read.perSide() }
  return () => ({ kind: 'circuit', ...own, parts: readParts(draft.parts, reportOn) })
}

/**
 * An untouched exercise is handed back as it is stored, and so is an untouched
 * dose under a new name or cue: a check-in answers a dose, so the same dose
 * must not come back written another way.
 */
function buildExercise(draft: ExerciseDraft, reportOn: PartReport): SessionItem {
  const { source } = draft
  const stored = source === null ? null : exerciseDraftOf(source)
  if (source !== null && stored !== null && isSameExercise(draft, stored)) return source
  const report = reportOn(null)
  const name = readName(draft.name, report)
  const variant = shortText(draft.variant, 'variant', 'The version', MAX_VARIANT_LENGTH, report)
  const dose =
    source !== null && stored !== null && isSameWholeDose(draft, stored)
      ? () => source.dose
      : readDose(draft, reportOn)
  // Read before the parts, as on screen, so the first problem is the topmost one.
  const cues = readCues(draft.cues, report)
  return {
    id: draft.id,
    name,
    ...(variant !== '' && { variant }),
    dose: dose(),
    cues,
    ...(source?.diagram !== undefined && { diagram: source.diagram }),
  }
}

/** The dose a row can show, or null while one of its own fields doesn't fit. */
export function draftDose(draft: ExerciseDraft): Dose | null {
  const own: readonly PlanField[] = DOSE_FIELDS[draft.dose.kind]
  let fits = true
  const { dose } = buildExercise(draft, (partId) => (field) => {
    if (partId === null && own.includes(field)) fits = false
  })
  return fits ? dose : null
}

/**
 * The route the drafts describe, or the first problem in list order. An
 * exercise (or circuit part) nobody changed comes back as the very object it
 * was made from, so nothing the editor doesn't show can be lost.
 */
export function buildRoute(route: RouteHead, drafts: readonly ExerciseDraft[]): RouteBuild {
  const problems: PlanDraftProblem[] = []
  const items = drafts.map((draft) =>
    buildExercise(draft, (partId) => (field, message) => {
      problems.push({ itemId: draft.id, partId, field, message })
    }),
  )
  // The editor's own buttons stop short of both; this holds for any other caller.
  if (drafts.length === 0 || drafts.length > MAX_ITEMS_PER_ROUTE) {
    problems.push({
      itemId: drafts.at(-1)?.id ?? '',
      partId: null,
      field: 'name',
      message: `A plan needs from 1 to ${MAX_ITEMS_PER_ROUTE} exercises.`,
    })
  }
  const [problem] = problems
  if (problem !== undefined) return { problem }
  return { route: { id: route.id, name: route.name, items: items as SessionRoute['items'] } }
}
