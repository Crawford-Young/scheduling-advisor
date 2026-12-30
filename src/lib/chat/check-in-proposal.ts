import { z } from 'zod'
import {
  buildCheckInResults,
  checkInFieldGroup,
  initialItemDraft,
  type ItemDraft,
} from '@/lib/check-in-draft'
import {
  MAX_ITEM_REF_LENGTH,
  readyWalk,
  type SessionWalk,
  walkItems,
  type WalkRefused,
} from '@/lib/chat/session-walk'
import {
  type CheckInActual,
  type CheckInResult,
  checkInResultsSchema,
  type CheckInStatus,
  checkInStatusSchema,
  type Dose,
  MAX_ITEMS_PER_ROUTE,
  MAX_NOTE_LENGTH,
  MAX_WEIGHT_LENGTH,
  type SessionItem,
} from '@/lib/schemas/session-plan'
import { formatDose } from '@/lib/session-plan-format'
import { boxText } from '@/lib/typed-number'

// Cy's check-in proposal (cybond-specs#5, "Walk me through it"). A pure module:
// it reads and writes nothing, so the tool and the card share it. The only
// write is the card's, on the person's tap, through the same `saveCheckInChanges`
// the session page uses. The session is the one the chat was opened for: the model
// names items by the refs in its context block and never an event.

export const CHECK_IN_PROPOSAL_TOOL_NAME = 'proposeCheckIn'

/** What the model may send: strict, so an event id or any other field is refused. */
export const proposeCheckInInputSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        item: z
          .string()
          .max(MAX_ITEM_REF_LENGTH)
          .describe("The item's ref from the plan in the context block, such as i1."),
        status: checkInStatusSchema.describe(
          'done: as planned or near it. partial: some of it. skipped: none of it.',
        ),
        values: z
          .array(z.number())
          .optional()
          .describe(
            'The numbers the item takes, in the order its plan line names them, 0 for one not done. Leave out when it was done exactly as planned or skipped.',
          ),
        weight: z
          .string()
          .max(MAX_WEIGHT_LENGTH)
          .optional()
          .describe('The weight used, in their words. Leave out when it was the planned one.'),
        note: z
          .string()
          .max(MAX_NOTE_LENGTH)
          .optional()
          .describe('What they said about the item, in their own words.'),
      }),
    )
    .min(1)
    .max(MAX_ITEMS_PER_ROUTE),
})
export type ProposeCheckInInput = z.infer<typeof proposeCheckInInputSchema>
type ReportedItem = ProposeCheckInInput['items'][number]

const proposalLineSchema = z.strictObject({
  name: z.string().min(1),
  planned: z.string().min(1),
  /** What was done, in words; absent for a skipped item. */
  actual: z.string().min(1).optional(),
})
export type CheckInProposalLine = Readonly<z.infer<typeof proposalLineSchema>>

const checkInProposalSchema = z
  .strictObject({
    eventId: z.guid(),
    title: z.string(),
    /** The start and plan the card was built from; the save refuses when either has changed. */
    startAt: z.iso.datetime(),
    planVersion: z.string().min(1),
    routeId: z.string().min(1),
    /** Only when the plan offers a choice of routes. */
    routeName: z.string().min(1).optional(),
    results: checkInResultsSchema,
    /** One per result, in the same order. */
    lines: z.array(proposalLineSchema),
    /** A weight is recorded that can become, or move, the plan of the series' later sessions. */
    weightCarries: z.literal(true).optional(),
  })
  .refine(({ results, lines }) => results.length === lines.length)
export type CheckInProposal = Readonly<z.infer<typeof checkInProposalSchema>>

/** The numbers an item takes, in order, as Cy's plan line and the tool's refusals word them. */
export function takenNumbers(dose: Dose): string {
  const labels = checkInFieldGroup(dose)
    .fields.map(({ label }) => label)
    .join(', ')
  switch (dose.kind) {
    case 'sets':
      return `reps for ${labels}`
    case 'hold':
      return `seconds for ${labels}`
    case 'duration':
      return 'minutes'
    case 'intervals':
    case 'circuit':
      return `rounds completed, out of ${dose.rounds}`
  }
}

/** One reported item as the draft the check-in form would hold, or why it can't be one. */
function reportedDraft(item: SessionItem, reported: ReportedItem): ItemDraft | WalkRefused {
  const planned = initialItemDraft(item, undefined)
  const { status, values, weight, note } = reported
  const count = planned.values.length
  if (status === 'partial' && values === undefined) {
    return {
      error: `${item.name} was done in part, so it needs its numbers: ${takenNumbers(item.dose)}. Ask the person.`,
    }
  }
  if (status !== 'skipped' && values !== undefined && values.length !== count) {
    return {
      error: `${item.name} takes ${count} ${count === 1 ? 'number' : 'numbers'}: ${takenNumbers(item.dose)}. Use 0 for one not done.`,
    }
  }
  return {
    status,
    values: values?.map(boxText) ?? planned.values,
    weight: weight ?? planned.weight,
    note: note ?? '',
  }
}

/** Sets or holds in words: "Reps per set: 8, 8, 6 at 5 kg". */
function countsLine(dose: Dose, counts: readonly number[], weight: string | undefined): string {
  const sides = dose.perSide === true ? ' (left, right)' : ''
  const load = weight === undefined ? '' : ` at ${weight}`
  return `${checkInFieldGroup(dose).legend}: ${counts.join(', ')}${sides}${load}`
}

/** Rounds in words, against the plan's own count. */
function roundsLine(dose: Dose, rounds: number): string {
  const planned = dose.kind === 'intervals' || dose.kind === 'circuit' ? dose.rounds : rounds
  return `${rounds} of ${planned} ${planned === 1 ? 'round' : 'rounds'}`
}

/** A result's numbers in words. */
function actualLine(dose: Dose, actual: CheckInActual): string {
  switch (actual.kind) {
    case 'sets':
      return countsLine(dose, actual.reps, actual.weight)
    case 'hold':
      return countsLine(dose, actual.holdSec, actual.weight)
    case 'duration':
      return `${actual.minutes} min`
    case 'intervals':
    case 'circuit':
      return roundsLine(dose, actual.rounds)
  }
}

function proposalLine(item: SessionItem, result: CheckInResult): CheckInProposalLine {
  const { actual } = result
  return {
    name: item.name,
    planned: formatDose(item.dose),
    ...(actual !== undefined && { actual: actualLine(item.dose, actual) }),
  }
}

/**
 * The check-in the person's words add up to, or a refusal the model can act on.
 * The results are built by the check-in form's own `buildCheckInResults`, so a
 * card holds only what the session page could save: every item of one route,
 * each with a result, in plan order.
 */
export function buildCheckInProposal(
  session: SessionWalk | null,
  input: ProposeCheckInInput,
): CheckInProposal | WalkRefused {
  const walk = readyWalk(session)
  if ('error' in walk) return walk
  const planItems = walkItems(walk.plan)
  const reported = new Map<string, ReportedItem>()
  for (const entry of input.items) {
    if (!planItems.some(({ ref }) => ref === entry.item)) {
      return { error: `There is no item ${entry.item} in this plan.` }
    }
    if (reported.has(entry.item)) return { error: `Item ${entry.item} is reported twice.` }
    reported.set(entry.item, entry)
  }

  const routes = new Set(planItems.filter(({ ref }) => reported.has(ref)).map((i) => i.route))
  const [route] = routes
  if (route === undefined || routes.size > 1) {
    return { error: 'These items are from different routes. Report the items of one route only.' }
  }
  const routeItems = planItems.filter((entry) => entry.route === route)
  const missing = routeItems.filter(({ ref }) => !reported.has(ref))
  if (missing.length > 0) {
    const named = missing.map(({ ref, item }) => `${ref} (${item.name})`).join(', ')
    return { error: `Every item needs a result. Missing: ${named}.` }
  }

  const drafts: ItemDraft[] = []
  for (const { ref, item } of routeItems) {
    const draft = reportedDraft(item, reported.get(ref)!)
    if ('error' in draft) return draft
    drafts.push(draft)
  }
  const built = buildCheckInResults(route.items, drafts)
  if ('error' in built) return { error: built.error }

  const hasWeight = built.results.some(
    ({ actual }) => actual?.kind === 'sets' && actual.weight !== undefined,
  )
  return {
    eventId: walk.eventId,
    title: walk.title,
    startAt: walk.startAt.toISOString(),
    planVersion: walk.planVersion,
    routeId: route.id,
    ...(walk.plan.routes.length > 1 && { routeName: route.name }),
    results: built.results,
    lines: route.items.map((item, index) => proposalLine(item, built.results[index]!)),
    ...(walk.inSeries && hasWeight && { weightCarries: true as const }),
  }
}

/** A tool output as a proposal; null for a refusal or any other shape (no card is drawn). */
export function parseCheckInProposal(result: unknown): CheckInProposal | null {
  const parsed = checkInProposalSchema.safeParse(result)
  return parsed.success ? parsed.data : null
}

/** How the session page's own radio group words each result. */
export const CHECK_IN_STATUS_LABELS: Readonly<Record<CheckInStatus, string>> = {
  done: 'Done',
  partial: 'Partly',
  skipped: 'Skipped',
}

/** Everything a check-in card holds, item by item: `Squat: partly, Reps per set: 8, 8, 3; …`. */
export function checkInCardDetail({
  results,
  lines,
}: Pick<CheckInProposal, 'results' | 'lines'>): string {
  return results
    .map(({ status, note }, index) => {
      const { name, actual } = lines[index]!
      const parts = [
        CHECK_IN_STATUS_LABELS[status].toLowerCase(),
        actual,
        note === undefined ? undefined : `note: ${note}`,
      ]
      return `${name}: ${parts.filter((part) => part !== undefined).join(', ')}`
    })
    .join('; ')
}

/** What a check-in card proposes (`Check in …`), or what it saved (`Checked in …`). */
export function checkInCardSummary(
  { title, results }: Pick<CheckInProposal, 'title' | 'results'>,
  saved: boolean,
): string {
  const counts = checkInStatusSchema.options
    .map((status) => ({ status, count: results.filter((r) => r.status === status).length }))
    .filter(({ count }) => count > 0)
    .map(({ status, count }) => `${count} ${CHECK_IN_STATUS_LABELS[status].toLowerCase()}`)
  return `${saved ? 'Checked in' : 'Check in'} ${title}: ${counts.join(', ')}`
}
