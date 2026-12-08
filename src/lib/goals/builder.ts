import type {
  CreateGoalRequest,
  NewMeasureInput,
  SLICE_1_TARGET_KINDS,
  TargetInput,
} from '@/lib/schemas/goals'
import { toCanonical, unitLabel, type MeasureDimension, type UnitPrefs } from '@/lib/units'

// The goal builder's form state and its conversion to `createGoal` input
// (cybond-specs#39). Pure and client-safe: numbers are typed in the owner's
// units and converted with `toCanonical` here, so the server only ever sees
// canonical values. The server re-validates everything (strict Zod).

/** The kinds the hand-built form offers: every kind but `checkpoint`. */
export type DraftKind = (typeof SLICE_1_TARGET_KINDS)[number]
export type DraftWindow = TargetInput['window']
export type DraftAggregation = TargetInput['aggregation']

/** A target as the form holds it: strings straight from the inputs. */
export interface TargetDraft {
  readonly key: string
  /** An existing measure id, or `NEW_MEASURE`. */
  readonly measure: string
  readonly newName: string
  readonly newDimension: MeasureDimension
  readonly newFreeUnit: string
  readonly label: string
  readonly kind: DraftKind
  readonly window: DraftWindow
  readonly aggregation: DraftAggregation
  readonly comparator: 'gte' | 'lte'
  readonly direction: 'down' | 'up'
  readonly value: string
  readonly valueHi: string
  readonly baseline: string
  readonly dueOn: string
}

export interface ExistingMeasure {
  readonly id: string
  readonly name: string
  readonly dimension: MeasureDimension
  readonly freeUnit: string | null
}

/** Field errors keyed `title` or `<draft key>.<field>`. */
export type DraftErrors = Readonly<Record<string, string>>

export type BuildResult = { readonly input: CreateGoalRequest } | { readonly errors: DraftErrors }

export const NEW_MEASURE = 'new'
const MAINTAIN_KINDS: ReadonlySet<DraftKind> = new Set(['above', 'below', 'range'])
const DUE_KINDS: ReadonlySet<DraftKind> = new Set(['reach', 'change'])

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
export function readsEachEntry(draft: Pick<TargetDraft, 'kind' | 'window'>): boolean {
  return MAINTAIN_KINDS.has(draft.kind) && draft.window === 'entry'
}

export function takesDueDate(kind: DraftKind): boolean {
  return DUE_KINDS.has(kind)
}

/** The measure a draft reads: an existing one, or the new one it describes. */
export function draftMeasure(
  draft: TargetDraft,
  existing: readonly ExistingMeasure[],
): ExistingMeasure | null {
  if (draft.measure !== NEW_MEASURE) return existing.find((m) => m.id === draft.measure) ?? null
  return {
    id: NEW_MEASURE,
    name: draft.newName.trim(),
    dimension: draft.newDimension,
    freeUnit: draft.newDimension === 'free' ? draft.newFreeUnit.trim() : null,
  }
}

/** Counts are whole entry counts in no unit, so they are never converted. */
export function isCounting(draft: TargetDraft, dimension: MeasureDimension): boolean {
  return draft.aggregation === 'count' || dimension === 'done'
}

/** The unit a draft's numbers are typed in ('' for counts or an unknown measure). */
export function draftUnit(
  draft: TargetDraft,
  existing: readonly ExistingMeasure[],
  prefs: UnitPrefs,
): string {
  const measure = draftMeasure(draft, existing)
  if (measure === null || isCounting(draft, measure.dimension)) return ''
  return unitLabel(measure.dimension, prefs, measure.freeUnit)
}

type Parsed = { readonly value: number } | { readonly error: string }

function parseAmount(raw: string): Parsed {
  const text = raw.trim()
  const value = Number(text)
  if (text === '' || !Number.isFinite(value)) return { error: 'Enter a number' }
  if (value < 0) return { error: 'Enter 0 or more' }
  return { value }
}

interface Converted {
  readonly measure: NewMeasureInput | null
  readonly target: TargetInput | null
}

function convertDraft(
  draft: TargetDraft,
  existing: readonly ExistingMeasure[],
  prefs: UnitPrefs,
  newId: () => string,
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

  const canonical = (n: number): number =>
    isCounting(draft, measure.dimension) ? n : toCanonical(measure.dimension, n, prefs)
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
  if (value === null || valueHi === null || baseline === null)
    return { measure: null, target: null }

  const id = draft.measure === NEW_MEASURE ? newId() : measure.id
  const target: TargetInput = {
    measureId: id,
    label: draft.label.trim() || measure.name,
    kind: draft.kind,
    window: draft.window,
    aggregation: readsEachEntry(draft) ? 'latest' : draft.aggregation,
    value: draft.kind === 'change' && draft.direction === 'down' ? -value : value,
    ...(draft.kind === 'reach' ? { comparator: draft.comparator } : {}),
    ...(valueHi === undefined ? {} : { valueHi }),
    ...(baseline === undefined ? {} : { baseline }),
    ...(takesDueDate(draft.kind) && draft.dueOn !== '' ? { dueOn: draft.dueOn } : {}),
  }
  if (draft.measure !== NEW_MEASURE) return { measure: null, target }
  return {
    measure: {
      id,
      name: measure.name,
      dimension: measure.dimension,
      ...(measure.freeUnit === null ? {} : { freeUnit: measure.freeUnit }),
    },
    target,
  }
}

/** The form's state as `createGoal` input, or the field errors that stop it. */
export function buildGoalInput(
  title: string,
  drafts: readonly TargetDraft[],
  existing: readonly ExistingMeasure[],
  prefs: UnitPrefs,
  newId: () => string,
): BuildResult {
  const errors: Record<string, string> = {}
  if (title.trim() === '') errors.title = 'Enter a title'
  const converted = drafts.map((d) => convertDraft(d, existing, prefs, newId, errors))
  if (Object.keys(errors).length > 0) return { errors }
  return {
    input: {
      title: title.trim(),
      kind: 'ongoing',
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
