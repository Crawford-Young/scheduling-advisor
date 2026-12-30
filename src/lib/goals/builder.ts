import { TEMPLATE_MEASURES } from '@/lib/goals/templates'
import { checkpointDateError } from '@/lib/schemas/goals'
import type {
  CreateGoalRequest,
  GoalKind,
  MeasureKey,
  NewMeasureInput,
  SLICE_1_TARGET_KINDS,
  TargetInput,
  TemplateKey,
} from '@/lib/schemas/goals'
import { parseTypedNumber } from '@/lib/typed-number'
import { toCanonical, unitLabel, type MeasureDimension, type UnitPrefs } from '@/lib/units'

// The goal builder's form state and its conversion to `createGoal` input
// (cybond-specs#39). Pure and client-safe: numbers are typed in the owner's
// units and converted with `toCanonical` here, so the server only ever sees
// canonical values. The server re-validates everything (strict Zod).

/** The kinds the hand-built form offers: every kind but `checkpoint`. */
export type DraftKind = (typeof SLICE_1_TARGET_KINDS)[number]
/** Every kind a draft can hold: a template adds `checkpoint` to a milestone. */
export type GoalDraftKind = TargetInput['kind']
export type DraftWindow = TargetInput['window']
export type DraftAggregation = TargetInput['aggregation']

interface DraftFields {
  readonly key: string
  /** An existing measure id, `NEW_MEASURE`, or a `templateMeasureOption`. */
  readonly measure: string
  readonly newName: string
  readonly newDimension: MeasureDimension
  readonly newFreeUnit: string
  readonly label: string
  readonly window: DraftWindow
  readonly aggregation: DraftAggregation
  readonly comparator: 'gte' | 'lte'
  readonly direction: 'down' | 'up'
  readonly value: string
  readonly valueHi: string
  readonly baseline: string
  readonly dueOn: string
}

/** A target as the hand-built form holds it: strings straight from the inputs. */
export interface TargetDraft extends DraftFields {
  readonly kind: DraftKind
}

/** Any draft the builder converts: a hand-built one, or a template's (checkpoints included). */
export interface GoalTargetDraft extends DraftFields {
  readonly kind: GoalDraftKind
}

/** The goal-level fields beside the title; a hand-built goal is ongoing with none of them. */
export interface GoalDraftFields {
  readonly kind?: GoalKind
  /** A milestone's date, '' while unset. */
  readonly targetDate?: string
  readonly templateKeys?: readonly TemplateKey[]
  /** The day the goal starts (today for a new one): a checkpoint is not dated before it. */
  readonly startedOn?: string
}

export interface ExistingMeasure {
  readonly id: string
  readonly name: string
  readonly dimension: MeasureDimension
  readonly freeUnit: string | null
}

/** Field errors keyed `title` or `<draft key>.<field>`. */
export type DraftErrors = Readonly<Record<string, string>>

interface CreateBuilt {
  readonly input: CreateGoalRequest
}
interface CreateInvalid {
  readonly errors: DraftErrors
}
export type BuildResult = CreateBuilt | CreateInvalid

export const NEW_MEASURE = 'new'
const TEMPLATE_MEASURE_PREFIX = 'template:'
const MAINTAIN_KINDS: ReadonlySet<GoalDraftKind> = new Set(['above', 'below', 'range'])
const DUE_KINDS: ReadonlySet<GoalDraftKind> = new Set(['reach', 'change', 'checkpoint'])
const COMPARATOR_KINDS: ReadonlySet<GoalDraftKind> = new Set(['reach', 'checkpoint'])

/** A template measure as a draft's `measure`; the server find-or-creates it by key on save. */
export function templateMeasureOption(key: MeasureKey): string {
  return `${TEMPLATE_MEASURE_PREFIX}${key}`
}

function templateMeasureKey(measure: string): MeasureKey | null {
  if (!measure.startsWith(TEMPLATE_MEASURE_PREFIX)) return null
  const key = measure.slice(TEMPLATE_MEASURE_PREFIX.length)
  return Object.hasOwn(TEMPLATE_MEASURES, key) ? (key as MeasureKey) : null
}

export function newTargetDraft(key: string, measure: string = NEW_MEASURE): TargetDraft {
  return {
    key,
    measure,
    newName: '',
    newDimension: 'mass',
    newFreeUnit: '',
    label: '',
    kind: 'reach',
    window: 'entry',
    aggregation: 'latest',
    comparator: 'gte',
    direction: 'down',
    value: '',
    valueHi: '',
    baseline: '',
    dueOn: '',
  }
}

/** A maintain target on the entry window judges each entry, so it always reads the latest. */
export function readsEachEntry(draft: Pick<GoalTargetDraft, 'kind' | 'window'>): boolean {
  return MAINTAIN_KINDS.has(draft.kind) && draft.window === 'entry'
}

/** What a draft reads of its entries: a maintain target on the entry window reads the latest. */
function readAggregation(draft: GoalTargetDraft): DraftAggregation {
  return readsEachEntry(draft) ? 'latest' : draft.aggregation
}

export function takesDueDate(kind: GoalDraftKind): boolean {
  return DUE_KINDS.has(kind)
}

/** The measure a draft reads: an existing one, a template's, or the new one it describes. */
export function draftMeasure(
  draft: GoalTargetDraft,
  existing: readonly ExistingMeasure[],
): ExistingMeasure | null {
  const key = templateMeasureKey(draft.measure)
  if (key !== null) {
    const spec = TEMPLATE_MEASURES[key]
    return {
      id: draft.measure,
      name: spec.name,
      dimension: spec.dimension,
      freeUnit: spec.freeUnit ?? null,
    }
  }
  if (draft.measure !== NEW_MEASURE) return existing.find((m) => m.id === draft.measure) ?? null
  return {
    id: NEW_MEASURE,
    name: draft.newName.trim(),
    dimension: draft.newDimension,
    freeUnit: draft.newDimension === 'free' ? draft.newFreeUnit.trim() : null,
  }
}

/** Anything that aggregates entries: a draft, or a stored target on the goal page. */
export interface Aggregated {
  readonly aggregation: DraftAggregation
}

/** Counts are whole entry counts in no unit, so they are never converted. */
export function isCounting(target: Aggregated, dimension: MeasureDimension): boolean {
  return target.aggregation === 'count' || dimension === 'done'
}

/** The unit a draft's numbers are typed in ('' for counts or an unknown measure). */
export function draftUnit(
  draft: GoalTargetDraft,
  existing: readonly ExistingMeasure[],
  prefs: UnitPrefs,
): string {
  const measure = draftMeasure(draft, existing)
  const aggregation = readAggregation(draft)
  if (measure === null || isCounting({ aggregation }, measure.dimension)) return ''
  return unitLabel(measure.dimension, prefs, measure.freeUnit)
}

interface ParsedAmount {
  readonly value: number
}
interface AmountError {
  readonly error: string
}
type Parsed = ParsedAmount | AmountError

function parseAmount(raw: string): Parsed {
  const parsed = parseTypedNumber(raw)
  if ('value' in parsed && parsed.value < 0) return { error: 'Enter 0 or more' }
  return parsed
}

interface Converted {
  readonly measure: NewMeasureInput | null
  readonly target: TargetInput | null
}

/** The id a draft's measure is sent under, and whether this draft is the one that adds it. */
interface MeasureRef {
  readonly id: string
  readonly key?: MeasureKey
  readonly isNew: boolean
}

/** A draft's measure ref; null for a new measure's name already given another type or unit. */
type RefOf = (draft: GoalTargetDraft, measure: ExistingMeasure) => MeasureRef | null

/**
 * Drafts sharing a template measure share one id, and the first of them adds it.
 * So do new-measure drafts sharing a name: a name is unique per person, so it
 * can only mean one measure, and it must keep one type and unit.
 */
function measureRefs(newId: () => string): RefOf {
  const keyed = new Map<MeasureKey, string>()
  const named = new Map<string, ExistingMeasure & { readonly ref: string }>()
  return (draft, measure) => {
    const { id } = measure
    if (draft.measure === NEW_MEASURE) {
      // An unnamed one is refused already ("Name the measure").
      if (measure.name === '') return { id: newId(), isNew: true }
      const name = measure.name.toLowerCase()
      const seen = named.get(name)
      if (seen === undefined) {
        const fresh = newId()
        named.set(name, { ...measure, ref: fresh })
        return { id: fresh, isNew: true }
      }
      const same = seen.dimension === measure.dimension && seen.freeUnit === measure.freeUnit
      return same ? { id: seen.ref, isNew: false } : null
    }
    const key = templateMeasureKey(draft.measure)
    if (key === null) return { id, isNew: false }
    const known = keyed.get(key)
    if (known !== undefined) return { id: known, key, isNew: false }
    const fresh = newId()
    keyed.set(key, fresh)
    return { id: fresh, key, isNew: true }
  }
}

function convertDraft(
  draft: GoalTargetDraft,
  existing: readonly ExistingMeasure[],
  prefs: UnitPrefs,
  refOf: RefOf,
  errors: Record<string, string>,
): Converted {
  const fail = (field: string, message: string): void => {
    errors[`${draft.key}.${field}`] = message
  }
  const measure = draftMeasure(draft, existing)
  if (measure === null) {
    fail('measure', 'Choose a measure')
    return { measure: null, target: null }
  }
  if (measure.name === '') fail('newName', 'Name the measure')
  if (measure.freeUnit === '') fail('newFreeUnit', 'Enter a unit, such as pages')

  const aggregation = readAggregation(draft)
  const canonical = (n: number): number =>
    isCounting({ aggregation }, measure.dimension) ? n : toCanonical(measure.dimension, n, prefs)
  const amount = (field: 'value' | 'valueHi' | 'baseline'): number | null => {
    const parsed = parseAmount(draft[field])
    if ('error' in parsed) {
      fail(field, parsed.error)
      return null
    }
    return canonical(parsed.value)
  }

  const value = amount('value')
  if (draft.kind === 'change' && value === 0) fail('value', 'Enter a change above 0')
  const valueHi = draft.kind === 'range' ? amount('valueHi') : undefined
  if (valueHi != null && value !== null && valueHi <= value) {
    fail('valueHi', 'Enter a high value above the low value')
  }
  const baseline = draft.kind === 'change' ? amount('baseline') : undefined
  if (draft.kind === 'checkpoint' && draft.dueOn === '') fail('dueOn', 'Enter a due date')
  if (value === null || valueHi === null || baseline === null)
    return { measure: null, target: null }

  const ref = refOf(draft, measure)
  if (ref === null) {
    fail('newName', 'Another new measure has this name with a different type or unit')
    return { measure: null, target: null }
  }
  const target: TargetInput = {
    measureId: ref.id,
    label: draft.label.trim() || measure.name,
    kind: draft.kind,
    window: draft.window,
    aggregation,
    value: draft.kind === 'change' && draft.direction === 'down' ? -value : value,
    ...(COMPARATOR_KINDS.has(draft.kind) ? { comparator: draft.comparator } : {}),
    ...(valueHi === undefined ? {} : { valueHi }),
    ...(baseline === undefined ? {} : { baseline }),
    ...(takesDueDate(draft.kind) && draft.dueOn !== '' ? { dueOn: draft.dueOn } : {}),
  }
  if (!ref.isNew) return { measure: null, target }
  return {
    measure: {
      id: ref.id,
      name: measure.name,
      dimension: measure.dimension,
      ...(measure.freeUnit === null ? {} : { freeUnit: measure.freeUnit }),
      ...(ref.key === undefined ? {} : { key: ref.key }),
    },
    target,
  }
}

/**
 * The form's state as `createGoal` input, or the field errors that stop it.
 * `goal` carries what a template adds: a milestone's date and the provenance.
 */
export function buildGoalInput(
  title: string,
  drafts: readonly GoalTargetDraft[],
  existing: readonly ExistingMeasure[],
  prefs: UnitPrefs,
  newId: () => string,
  goal: GoalDraftFields = {},
): BuildResult {
  const errors: Record<string, string> = {}
  if (title.trim() === '') errors.title = 'Enter a title'
  const kind = goal.kind ?? 'ongoing'
  const targetDate = goal.targetDate ?? ''
  const templateKeys = goal.templateKeys ?? []
  if (kind === 'milestone' && targetDate === '') errors.targetDate = 'Choose a target date'
  const refOf = measureRefs(newId)
  const converted = drafts.map((d) => convertDraft(d, existing, prefs, refOf, errors))
  if (goal.startedOn !== undefined) {
    const span = { startedOn: goal.startedOn, targetDate: targetDate === '' ? null : targetDate }
    for (const draft of drafts) {
      const outside =
        draft.kind === 'checkpoint' && draft.dueOn !== ''
          ? checkpointDateError(draft.dueOn, span)
          : null
      if (outside !== null) errors[`${draft.key}.dueOn`] = outside
    }
  }
  if (Object.keys(errors).length > 0) return { errors }
  return {
    input: {
      title: title.trim(),
      kind,
      ...(kind === 'milestone' ? { targetDate } : {}),
      ...(templateKeys.length > 0 ? { templateKeys: [...templateKeys] } : {}),
      measures: converted.flatMap((c) => (c.measure === null ? [] : [c.measure])),
      targets: converted.map((c) => c.target as TargetInput),
    },
  }
}

interface FlatError {
  readonly formErrors?: readonly string[]
  readonly fieldErrors?: Readonly<Record<string, readonly string[] | undefined>>
}

/** One readable line from a server action's `error` (a string or a flattened Zod error). */
export function actionErrorText(error: unknown, fallback: string): string {
  if (typeof error === 'string') return error
  if (typeof error === 'object' && error !== null) {
    const flat = error as FlatError
    const first =
      flat.formErrors?.[0] ?? Object.values(flat.fieldErrors ?? {}).find((m) => m?.length)?.[0]
    if (first !== undefined) return first
  }
  return fallback
}
