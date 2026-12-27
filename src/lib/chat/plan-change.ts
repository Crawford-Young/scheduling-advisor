import { z } from 'zod'
import { cleanPersonText } from '@/lib/chat/person-text'
import {
  MAX_ITEM_REF_LENGTH,
  type WalkItem,
  walkItems,
  type WalkRefused,
} from '@/lib/chat/session-walk'
import { sameItem } from '@/lib/edited-marks'
import {
  type Dose,
  MAX_ITEMS_PER_ROUTE,
  MAX_NAME_LENGTH,
  MIN_DOSE_MINUTES,
  type SessionItem,
  type SessionPlan,
  sessionPlanSchema,
} from '@/lib/schemas/session-plan'
import { formatDose } from '@/lib/session-plan-format'
import { isNoHarder, weightWithAmount } from '@/lib/session-progression'

// Cy's change to one session's plan in a walk-through (cybond-specs#2). A pure,
// client-safe module: it reads and writes nothing. The model names what to
// change by the refs in its context block, never a whole plan, and
// `applyPlanChange` makes the new plan from the stored one: once for the card,
// and again on the server when the person confirms, so nothing the model or the
// browser sent is ever stored as a plan. Every item it does not name is the
// stored one, untouched.

export const PLAN_CHANGE_TOOL_NAME = 'proposePlanChange'

const count = z.number().int().positive().optional()

const itemChangeSchema = z.strictObject({
  item: z.string().max(MAX_ITEM_REF_LENGTH).describe("The item's ref, such as i1."),
  action: z
    .enum(['swap', 'lower', 'drop'])
    .describe('swap: another exercise in its place. lower: less of the same. drop: take it out.'),
  name: z.string().max(MAX_NAME_LENGTH).optional().describe('For a swap: the new exercise.'),
  sets: count,
  reps: count,
  holds: count,
  seconds: count.describe('Of each hold, or of work in each interval.'),
  minutes: z.number().min(MIN_DOSE_MINUTES).optional(),
  rounds: count,
  weight: z.number().positive().optional().describe('In the unit of the planned weight.'),
})
type ItemChange = Readonly<z.infer<typeof itemChangeSchema>>

/** What the model may send: strict, so an event id, cues or a whole plan is refused. */
export const planChangeSchema = z.strictObject({
  changes: z
    .array(itemChangeSchema)
    .max(MAX_ITEMS_PER_ROUTE)
    .optional()
    .describe('Give only the numbers that change. None may be higher than planned.'),
  order: z
    .array(z.string().max(MAX_ITEM_REF_LENGTH))
    .max(MAX_ITEMS_PER_ROUTE)
    .optional()
    .describe('Only to reorder: the ref of every item of the route that stays, in the new order.'),
})
export type PlanChangeInput = z.infer<typeof planChangeSchema>

const lineSchema = z.strictObject({
  action: itemChangeSchema.shape.action,
  name: z.string().min(1),
  before: z.string().min(1),
  /** Only for a swap. */
  newName: z.string().min(1).optional(),
  /** Absent for a dropped item. */
  after: z.string().min(1).optional(),
})
export type PlanChangeLine = Readonly<z.infer<typeof lineSchema>>

const orderSchema = z.strictObject({ before: z.array(z.string()), after: z.array(z.string()) })

const planChangeProposalSchema = z
  .strictObject({
    eventId: z.guid(),
    title: z.string(),
    /** The start and plan the card was built from; the save refuses when either has changed. */
    startAt: z.iso.datetime(),
    planVersion: z.string().min(1),
    /** Names the plan with the change in it, so a second Confirm finds it already saved. */
    afterVersion: z.string().min(1),
    /** Only when the plan offers a choice of routes. */
    routeName: z.string().min(1).optional(),
    change: planChangeSchema,
    /** One per swap. Kept on the card, so every Confirm of it makes the same plan. */
    newIds: z.array(z.guid()),
    lines: z.array(lineSchema),
    order: orderSchema.optional(),
  })
  .refine(({ lines, order }) => lines.length > 0 || order !== undefined)
export type PlanChangeProposal = Readonly<z.infer<typeof planChangeProposalSchema>>

/** The plan with a change in it, and what the card shows of it. */
export interface AppliedPlanChange {
  readonly plan: SessionPlan
  readonly routeName?: string
  readonly lines: PlanChangeLine[]
  readonly order?: PlanChangeProposal['order']
}

const NUMBER_FIELDS = ['sets', 'reps', 'holds', 'seconds', 'minutes', 'rounds', 'weight'] as const
type NumberField = (typeof NUMBER_FIELDS)[number]

/** The numbers of each kind of dose a change may lower. */
const TAKEN_FIELDS: Readonly<Record<Dose['kind'], readonly NumberField[]>> = {
  sets: ['sets', 'reps', 'weight'],
  hold: ['holds', 'seconds'],
  duration: ['minutes'],
  intervals: ['rounds', 'seconds'],
  circuit: ['rounds'],
}

/** An item's name, with its variant when it has one. */
function fullName({ name, variant }: SessionItem): string {
  return variant === undefined ? name : `${name} (${variant})`
}

/** The dose with the change's numbers in it, its weight apart; one not given stays. */
function withNumbers(dose: Dose, change: ItemChange): Dose {
  switch (dose.kind) {
    case 'sets': {
      const { sets = dose.sets, reps = dose.repsMax } = change
      return { ...dose, sets, repsMin: Math.min(dose.repsMin, reps), repsMax: reps }
    }
    case 'hold':
      return {
        ...dose,
        holds: change.holds ?? dose.holds,
        holdSec: change.seconds ?? dose.holdSec,
      }
    case 'duration':
      return { ...dose, minutes: change.minutes ?? dose.minutes }
    case 'intervals':
      return {
        ...dose,
        rounds: change.rounds ?? dose.rounds,
        workSec: change.seconds ?? dose.workSec,
      }
    case 'circuit':
      return { ...dose, rounds: change.rounds ?? dose.rounds }
  }
}

function harderThanPlanned(item: SessionItem): WalkRefused {
  return {
    error: `That is harder than planned (${fullName(item)}, ${formatDose(item.dose)}). A change here keeps it as hard or makes it easier.`,
  }
}

/** The new exercise in an item's place, as the hand editor's swap makes it: no cues, no weight. */
function swapped(
  item: SessionItem,
  change: ItemChange,
  id: string | undefined,
): SessionItem | WalkRefused {
  const name = cleanPersonText(change.name ?? '', MAX_NAME_LENGTH)
  if (name === '') return { error: `The swap for ${item.name} needs a name.` }
  const planned = item.variant ?? item.name
  if (name.toLowerCase() === planned.toLowerCase()) {
    return { error: `That item is already ${planned}. To do less of it, use lower.` }
  }
  if (item.dose.kind === 'circuit') {
    return { error: `${item.name} is a circuit, so it can't be swapped here. Lower or drop it.` }
  }
  if (change.weight !== undefined) {
    return { error: 'A new exercise has no weight planned, so leave the weight out.' }
  }
  const dose = withNumbers(item.dose, change)
  if (dose.kind === 'sets') delete dose.weight
  // A missing id fails the plan check at the end.
  return { id: id ?? '', name, dose, cues: [] }
}

/** The same item with less to do. */
function lowered(item: SessionItem, change: ItemChange): SessionItem | WalkRefused {
  if (change.name !== undefined) return { error: 'For another exercise, use swap.' }
  const dose = withNumbers(item.dose, change)
  if (dose.kind === 'sets' && change.weight !== undefined) {
    const weight = weightWithAmount(dose.weight, change.weight)
    if (weight === null) return { error: `${item.name} has no planned weight to lower.` }
    dose.weight = weight
  }
  return { ...item, dose }
}

/** What the change leaves in the item's place: null when it is dropped. */
function changedItem(
  item: SessionItem,
  change: ItemChange,
  newId: () => string | undefined,
): SessionItem | null | WalkRefused {
  const given = NUMBER_FIELDS.filter((field) => change[field] !== undefined)
  if (change.action === 'drop') {
    return given.length > 0 ? { error: 'An item to drop takes no numbers.' } : null
  }
  const taken = TAKEN_FIELDS[item.dose.kind]
  const isMissing = change.action === 'lower' && change.name === undefined && given.length === 0
  if (isMissing || given.some((field) => !taken.includes(field))) {
    return { error: `${item.name} takes ${taken.join(', ')}.` }
  }
  const next = change.action === 'swap' ? swapped(item, change, newId()) : lowered(item, change)
  if ('error' in next) return next
  if (!isNoHarder(item, next)) return harderThanPlanned(item)
  const readsTheSame =
    fullName(item) === fullName(next) && formatDose(item.dose) === formatDose(next.dose)
  return sameItem(item, next) || readsTheSame
    ? { error: `${fullName(item)} is already ${formatDose(item.dose)}.` }
    : next
}

function lineOf(
  action: ItemChange['action'],
  item: SessionItem,
  next: SessionItem | null,
): PlanChangeLine {
  const shown = (one: SessionItem): string => `${fullName(one)}: ${formatDose(one.dose)}`
  return {
    action,
    name: fullName(item),
    before: shown(item),
    ...(next !== null && action === 'swap' && { newName: next.name }),
    ...(next !== null && { after: shown(next) }),
  }
}

/** The one route a change is about, or why it is about none. */
function routeOf(
  items: readonly WalkItem[],
  { changes = [], order = [] }: PlanChangeInput,
): WalkItem['route'] | WalkRefused {
  const refs = [...changes.map(({ item }) => item), ...order]
  if (refs.length === 0) return { error: 'Say what to change: an item, or the order.' }
  const unknown = refs.find((ref) => !items.some((entry) => entry.ref === ref))
  if (unknown !== undefined) return { error: `There is no item ${unknown} in this plan.` }
  const twice = changes.find(({ item }, at) => changes.findIndex((c) => c.item === item) !== at)
  if (twice !== undefined) return { error: `Item ${twice.item} is changed twice.` }
  const [route, ...others] = new Set(
    items.filter(({ ref }) => refs.includes(ref)).map((entry) => entry.route),
  )
  return others.length > 0
    ? { error: 'These items are from different routes. Change one route at a time.' }
    : route!
}

/** An item that stays, under the ref it had. */
interface KeptItem {
  readonly ref: string
  readonly item: SessionItem
}

/** The items that stay in the order asked for, or why that is no order of them. */
function inOrder(
  kept: readonly KeptItem[],
  order: readonly string[] | undefined,
): readonly KeptItem[] | WalkRefused {
  if (order === undefined) return kept
  const sorted = order.flatMap((ref) => kept.filter((entry) => entry.ref === ref))
  if (sorted.length !== kept.length || new Set(order).size !== kept.length) {
    const refs = kept.map(({ ref }) => ref).join(', ')
    return { error: `The new order needs every item that stays, once: ${refs}.` }
  }
  return sorted
}

/**
 * The stored plan with the change in it, or a sentence the model can act on.
 * One new id per swap, in the order of the changes: the same ids make the same
 * plan again. No item goes past what is planned (`isNoHarder`).
 */
export function applyPlanChange(
  plan: SessionPlan,
  input: PlanChangeInput,
  newIds: readonly string[],
): AppliedPlanChange | WalkRefused {
  const items = walkItems(plan)
  const route = routeOf(items, input)
  if ('error' in route) return route
  const { changes = [] } = input

  const ids = [...newIds]
  const after = new Map<string, SessionItem | null>()
  for (const change of changes) {
    const { item } = items.find(({ ref }) => ref === change.item)!
    const next = changedItem(item, change, () => ids.shift())
    if (next !== null && 'error' in next) return next
    after.set(change.item, next)
  }

  const routeItems = items.filter((entry) => entry.route === route)
  const kept = routeItems.flatMap(({ ref, item }) => {
    const next = after.get(ref)
    return next === null ? [] : [{ ref, item: next ?? item }]
  })
  if (kept.length === 0) return { error: 'At least one item has to stay in the plan.' }
  const sorted = inOrder(kept, input.order)
  if ('error' in sorted) return sorted
  const isReordered = sorted.some(({ ref }, at) => ref !== kept[at]!.ref)
  if (changes.length === 0 && !isReordered) {
    return { error: 'The items are already in that order.' }
  }

  const [first, ...rest] = sorted.map(({ item }) => item)
  const changed: SessionPlan = {
    ...plan,
    routes: plan.routes.map((one) =>
      one === route ? { ...one, items: [first!, ...rest] } : one,
    ) as SessionPlan['routes'],
  }
  if (ids.length > 0 || !sessionPlanSchema.safeParse(changed).success) {
    return { error: 'This change is not a plan that can be saved.' }
  }
  const namesOf = (list: readonly KeptItem[]): string[] => list.map(({ item }) => fullName(item))
  return {
    plan: changed,
    ...(plan.routes.length > 1 && { routeName: route.name }),
    lines: routeItems.flatMap(({ ref, item }) => {
      const change = changes.find((one) => one.item === ref)
      return change === undefined ? [] : [lineOf(change.action, item, after.get(ref)!)]
    }),
    ...(isReordered && { order: { before: namesOf(kept), after: namesOf(sorted) } }),
  }
}

/** A tool output as a proposal; null for a refusal or any other shape (no card is drawn). */
export function parsePlanChangeProposal(result: unknown): PlanChangeProposal | null {
  const parsed = planChangeProposalSchema.safeParse(result)
  return parsed.success ? parsed.data : null
}

function shortLine({ action, name, newName }: PlanChangeLine): string {
  if (newName !== undefined) return `${name} to ${newName}`
  return action === 'drop' ? `drop ${name}` : `less ${name}`
}

/** How a plan card's summary starts, before and after its save. */
export const PLAN_CHANGE_PROPOSED_START = 'Change the plan of '
export const PLAN_CHANGE_SAVED_START = 'Changed the plan of '

/** What a plan card proposes (`Change the plan of …`), or what it saved (`Changed …`). */
export function planChangeCardSummary(
  { title, lines, order }: Pick<PlanChangeProposal, 'title' | 'lines' | 'order'>,
  saved: boolean,
): string {
  const parts = [...lines.map(shortLine), ...(order === undefined ? [] : ['new order'])]
  const start = saved ? PLAN_CHANGE_SAVED_START : PLAN_CHANGE_PROPOSED_START
  return `${start}${title}: ${parts.join(', ')}`
}

/** Everything a plan card shows, before and after. */
export function planChangeCardDetail({
  lines,
  order,
}: Pick<PlanChangeProposal, 'lines' | 'order'>): string {
  return [
    ...lines.map(({ before, after = 'dropped' }) => `${before} → ${after}`),
    ...(order === undefined ? [] : [`new order: ${order.after.join(', ')}`]),
  ].join('; ')
}
