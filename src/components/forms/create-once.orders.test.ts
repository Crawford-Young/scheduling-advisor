import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { describe, expect, it, vi } from 'vitest'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import { capSharing } from '@/server/duplicate-sharing'
import {
  createEventOnce,
  openCreateForm,
  sendTry,
  type CreateForm,
  type CreateKind,
} from './create-once'

// Up to four saves of one create form, held to five rules:
//
// a. A save never changes a stored event: the row is as the form's first stored
//    create made it, plus what was changed elsewhere.
// b. "Saved" is said only when what is stored equals the form at that press.
// c. The form never stores more events than one save of it showed.
// d. When the stored event differs, the answer says so and names each field, and
//    from then on the form sends nothing.
// e. After a try with no answer, a save goes out only as the one event or the one
//    series that every such try was. Any other sends nothing and says so; going
//    back to that kind sends again.
//
// Covered: each save as one event, as several days or as a series, whatever the
// save before it was; each with each fate in FATES, after at most one change from
// ELSEWHERE; every row of `inputs` typed before each save after the first; an event
// that starts fixed or not, and a copy whose sharing the server caps. Two orders
// that leave the same state are followed once.
//
// Not covered: a save made in the same instant as a change elsewhere; a create that
// lands after its event was deleted, or after a later save; a change elsewhere to a
// series or to several days; which days are ticked and which rule repeats; the
// several-day drag, which keeps no form; several creates stored in part (they are
// one insert); and what the form itself shows (calendar-client.test.tsx,
// new-series-button.test.tsx).

type Input = Parameters<typeof createEventOnce>[1]
interface Row extends Omit<Input, 'startAt' | 'endAt' | 'visibility' | 'details'> {
  readonly id: string
  readonly startAt: Date
  readonly endAt: Date
  readonly fixed: boolean
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly details: DetailBlock[]
  readonly createdAt: Date
  readonly updatedAt: Date
}

const FATES = [
  'answered',
  'stored, no answer',
  'not stored, no answer',
  'refused',
  'signed out',
  'old page',
] as const
type Fate = (typeof FATES)[number]
const MAYBE_STORED: readonly Fate[] = ['stored, no answer', 'not stored, no answer']

const at = (hour: number): { startAt: string; endAt: string } => ({
  startAt: `2026-07-06T${hour}:00:00.000Z`,
  endAt: `2026-07-06T${hour + 1}:00:00.000Z`,
})
const datesOf = ({ startAt, endAt }: Input): Pick<Row, 'startAt' | 'endAt'> => ({
  startAt: new Date(startAt!),
  endAt: new Date(endAt!),
})
const note = (shared: boolean): DetailBlock[] => [
  { id: 'b1', kind: 'note', text: 'Goggles', shared },
]
const FIRST = {
  title: 'Swim',
  ...at(10),
  allDay: false,
  color: null,
  location: null,
  description: null,
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
  fixed: false,
  tracked: false,
  weeklyTarget: null,
  details: note(false),
  remindMinutesBefore: null,
} satisfies Input

/** What the form shows at a save: the fields, and what the save makes of them. */
interface Typed {
  readonly kind: CreateKind
  readonly input: Input
}
const one = (input: Input): Typed => ({ kind: 'event', input })
/** The rows of `inputs` a form is first saved with: one of each kind. */
const FIRST_SAVES = 3
const inputs = (first: Input): Readonly<Record<string, Typed>> => ({
  first: one(first),
  'several days': { kind: 'events', input: first },
  series: { kind: 'series', input: first },
  'series, new title': { kind: 'series', input: { ...first, title: 'Swim club' } },
  'new time': one({ ...first, ...at(12) }),
  'new title': one({ ...first, title: 'Swim club' }),
  'new time and title': one({ ...first, ...at(12), title: 'Swim club' }),
  'new visibility': one({ ...first, visibility: 'friends' }),
  'block shared': one({ ...first, details: note(true) }),
  'Fixed switched': one({ ...first, fixed: !first.fixed }),
})
/** How many events a save of each kind shows. */
const SHOWS: Readonly<Record<CreateKind, number>> = { event: 1, events: 2, series: 3 }

/** What another device may do to the row; one that changes nothing is not an order. */
const ELSEWHERE: Readonly<Record<string, (row: Row) => Partial<Row> | null>> = {
  'title X': () => ({ title: 'Dentist' }),
  'title as typed later': () => ({ title: 'Swim club' }),
  'time X': () => datesOf(at(16)),
  'visibility X': () => ({ visibility: 'busy' }),
  'place X': () => ({ location: 'Pool 2' }),
  'Shared switched': ({ details }) => ({ details: note(!details[0]!.shared) }),
  'Fixed switched elsewhere': ({ fixed }) => ({ fixed: !fixed }),
  deleted: () => null,
}
const BEFORE = [undefined, ...Object.keys(ELSEWHERE)]

interface World {
  readonly row: Row | null
  /** The row had the form changed nothing in it: its first create and the changes elsewhere. */
  readonly owed: Row | null
  /** What the form stored as several days or as a series. */
  readonly others: readonly Typed[]
  /** The kinds of the saves that had no answer. */
  readonly lost: readonly CreateKind[]
  /** The most events any one save of the form showed. */
  readonly shown: number
  /** The person was told the stored event differs: nothing may be sent again. */
  readonly told: boolean
}
const EMPTY: World = { row: null, owed: null, others: [], lost: [], shown: 0, told: false }
const SOURCE = { visibility: 'busy', locationVisible: false, descriptionVisible: false } as const
const run = { world: EMPTY, fate: 'answered' as Fate, calls: 0 }

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const differing = (input: object, row: Row): string[] =>
  Object.keys(input).filter(
    (key) => !same(input[key as keyof typeof input], row[key as keyof Row] ?? null),
  )

/** The first call of a save has the fate of that save; any other is answered. */
function call<T>(work: () => T): { data: T } | { error: string } {
  run.calls += 1
  const fate = run.calls === 1 ? run.fate : 'answered'
  if (fate === 'refused') return { error: 'Too many requests' }
  if (fate === 'signed out') throw new Error(SIGNED_OUT_ACTION_MESSAGE)
  if (fate === 'old page') throw new UnrecognizedActionError('Server Action not found')
  if (fate === 'not stored, no answer') throw new TypeError('Failed to fetch')
  const data = work()
  if (fate === 'stored, no answer') throw new TypeError('Failed to fetch')
  return { data }
}

const OTHER_ID = 'c: a second event'
const MADE = new Date(0)
const MOVED = new Date(1)

vi.mock('@/db', () => ({ db: {} }))
// `createEventFor` (src/server/core/events.ts): a stored id is answered with its row.
vi.mock('@/server/actions/events', () => ({
  createEvent: async ({ duplicateOf, ...input }: Input & { id: string; duplicateOf?: string }) =>
    call(() => {
      const { row } = run.world
      if (row !== null) return row.id === input.id ? row : { ...row, title: OTHER_ID }
      const made = { ...input, ...datesOf(input), createdAt: MADE, updatedAt: MADE } as Row
      const stored = { ...made, ...(duplicateOf !== undefined && capSharing(made, SOURCE)) }
      run.world = { ...run.world, row: stored, owed: stored }
      return stored
    }),
  updateEvent: async (sent: Input) =>
    call(() => {
      const times = Object.entries(sent.startAt === undefined ? {} : datesOf(sent))
      const row = { ...run.world.row!, ...sent, ...Object.fromEntries(times) } as Row
      run.world = { ...run.world, row }
      return row
    }),
}))

/** `createEvents`: no id, so every call stores its rows. */
async function createSeveral(input: Input): Promise<object> {
  return call(() => {
    const { others } = run.world
    run.world = { ...run.world, others: [...others, { kind: 'events', input }] }
    return input
  })
}

const SERIES_REFUSED = { error: 'Could not create this series' }
/** `createSeriesFor`: a stored id is answered with its series, or refused when that differs. */
async function createOneSeries(input: Input): Promise<object> {
  const { others } = run.world
  const stored = others.find(({ kind }) => kind === 'series')
  const result = call(() => {
    if (!stored) run.world = { ...run.world, others: [...others, { kind: 'series', input }] }
    return input
  })
  return 'data' in result && stored && !same(stored.input, input) ? SERIES_REFUSED : result
}

/** The one call each kind of save makes, as calendar-client.tsx sends it. */
const SENDS: Readonly<Record<CreateKind, (form: CreateForm, input: Input) => Promise<object>>> = {
  event: createEventOnce,
  events: (_, input) => createSeveral(input),
  series: (_, input) => createOneSeries(input),
}

interface State {
  readonly form: CreateForm
  readonly world: World
  readonly path: string
}

/** The rules a save broke, from what is stored and what it answered. */
function broken(
  { form, world: before }: State,
  { kind, input }: Typed,
  answer: { stored?: Row; differing?: string[] } | null,
): string[] {
  const { row, owed, others } = run.world
  const wrong = same(row, owed) ? [] : [`a: changed ${differing(owed!, row!).join(', ')}`]
  const stored = others.reduce((sum, other) => sum + SHOWS[other.kind], row === null ? 0 : 1)
  const shown = Math.max(before.shown, SHOWS[kind])
  if (stored > shown) wrong.push(`c: ${stored} events stored, ${shown} shown`)
  if (before.told) {
    if (run.calls > 0) wrong.push('d: sent again')
    if (answer === null || !('error' in answer)) wrong.push('d: not said again')
    return wrong
  }
  if (before.lost.some((earlier) => earlier !== kind || earlier === 'events')) {
    if (run.calls > 0) wrong.push('e: sent again')
    if (answer === null || !('error' in answer)) wrong.push('e: not said to be unsent')
    return wrong
  }
  if (run.calls === 0) return [...wrong, 'e: not sent']
  if (run.fate !== 'answered') return wrong
  if (answer === null) return [...wrong, 'no answer']
  if (kind !== 'event') {
    const equals = same(others.at(-1)!.input, input)
    return equals === 'data' in answer ? wrong : [...wrong, 'b: a stored series that differs']
  }
  // The first create of a copy may be stored stricter than typed: a normal save.
  const isFirst = form.duplicateOf !== undefined && before.lost.length === 0
  const typed = isFirst ? { ...input, ...capSharing(input as Required<Input>, SOURCE) } : input
  const differs = differing({ ...typed, ...datesOf(input) }, row!)
  if ('data' in answer) return differs.length > 0 ? [...wrong, `b: ${differs.join(', ')}`] : wrong
  if (differs.length === 0) return [...wrong, 'b: not said to be saved']
  const isNamed = same(answer.stored, row) && same(answer.differing?.toSorted(), differs.toSorted())
  return isNamed ? wrong : [...wrong, 'd: not named']
}

/** One save from `state`; the state it leaves, null when the form is done or a rule broke. */
async function saveOnce(
  state: State,
  [name, typed]: readonly [string, Typed],
  fate: Fate,
  elsewhere: string | undefined,
  wrong: string[],
): Promise<State | null> {
  let { world } = state
  if (elsewhere !== undefined) {
    const set = world.row && ELSEWHERE[elsewhere]!(world.row)
    if (world.row === null || (set && differing(set, world.row).length === 0)) return null
    const row = set && { ...world.row, ...set, updatedAt: MOVED }
    world = { ...world, row, owed: row }
  }
  Object.assign(run, { world, fate, calls: 0 })
  const form = { ...state.form, unanswered: [...state.form.unanswered] }
  const { kind, input } = typed
  const answer = await sendTry(form, kind, () => SENDS[kind](form, input)).catch(() => null)
  const problems = broken(state, typed, answer as Parameters<typeof broken>[2])
  const step = `${elsewhere === undefined ? '' : `[${elsewhere}] `}${name}: ${fate}`
  const path = `${state.path}${state.path && ' > '}${step}`
  if (problems.length > 0) wrong.push(`${problems.join(' + ')} | ${path}`)
  if (problems.length > 0 || (answer !== null && 'data' in answer)) return null
  const isLost = run.calls > 0 && MAYBE_STORED.includes(fate)
  const lost = [...new Set([...world.lost, ...(isLost ? [kind] : [])])].toSorted()
  const told = world.told || (kind === 'event' && run.calls > 0 && fate === 'answered')
  const shown = Math.max(world.shown, SHOWS[kind])
  return { form, world: { ...run.world, lost, shown, told }, path }
}

/** Orders that leave the same key go on alike. */
const keyOf = ({ form, world }: State): string =>
  JSON.stringify([{ ...form, unanswered: [...new Set(form.unanswered)].toSorted() }, world])

const SAVES = 4
const SHOWN = 12
const TIMEOUT_MS = 60_000

/** Follows the orders from an open form; the ones that break a rule, shortest first. */
async function follow(typed: Readonly<Record<string, Typed>>, form: CreateForm): Promise<string[]> {
  const wrong: string[] = []
  let states: readonly State[] = [{ form, world: EMPTY, path: '' }]
  for (let save = 1; save <= SAVES; save += 1) {
    const left = new Map<string, State>()
    const choices = Object.entries(typed).slice(0, save === 1 ? FIRST_SAVES : undefined)
    // No later save can show what became of the last one: only an answer counts.
    const fates = save === SAVES ? FATES.slice(0, 1) : FATES
    for (const state of states) {
      for (const choice of choices) {
        for (const fate of fates) {
          for (const elsewhere of BEFORE) {
            const next = await saveOnce(state, choice, fate, elsewhere, wrong)
            if (next !== null && !left.has(keyOf(next))) left.set(keyOf(next), next)
          }
        }
      }
    }
    states = [...left.values()]
  }
  return wrong
}

describe('up to four saves of one create form', () => {
  it.each([
    ['an event', inputs(FIRST), undefined],
    ['a fixed event', inputs({ ...FIRST, fixed: true }), undefined],
    ['a copy', inputs({ ...FIRST, visibility: 'public', locationVisible: true }), 'source'],
  ])(
    '%s: a stored event stays as it is, and "saved" is said only of what the form shows',
    async (_name, typed, duplicateOf) => {
      const wrong = await follow(typed, openCreateForm(duplicateOf))
      expect({ count: wrong.length, shortest: wrong.slice(0, SHOWN) }).toEqual({
        count: 0,
        shortest: [],
      })
    },
    TIMEOUT_MS,
  )
})
