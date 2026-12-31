import { createEvent } from '@/server/actions/events'
import { linkSeries } from '@/server/actions/goal-links'
import { setGoalDoneEvent } from '@/server/actions/goals'
import { createSeries } from '@/server/actions/series'
import { habitSeriesInput, needsGear } from '@/lib/goals/compose'
import type { HabitSuggestion } from '@/lib/goals/templates'
import {
  noticeActionError,
  noticeUnconfirmed,
  UNCONFIRMED,
  UNCONFIRMED_NOTICE,
} from '@/lib/action-error-notice'

// What a template goal adds after it is saved (cybond-specs#39 slice 3): the
// race as a one-off event, set as the goal's done event, and the suggested
// habits as tracked series linked to the goal. Every write is one of the
// existing server actions, each of which takes the caller from `auth()`; no id
// of a person is ever sent. A step that fails is reported, never retried
// here: the goal is already saved, and a retry of the whole form would make a
// second goal.

const ALL_DAY_START = 'T00:00'
const ALL_DAY_END = 'T23:59'
const NOT_LINKED = ' (created, but not linked to this goal)'
/**
 * For what would tell others something owner-only: the done event carries the
 * goal's title, and a habit that needs gear is offered from the person's gear.
 * Neither is left to their default visibility, which may put it on their
 * profile. They can share it afterwards.
 */
const OWNER_ONLY_VISIBILITY = 'private'

export interface DoneEventPlan {
  readonly title: string
  /** The goal's target date, `YYYY-MM-DD`: the event fills that local day. */
  readonly date: string
}

export interface HabitPlan {
  readonly habit: HabitSuggestion
  /** The measure its check-in asks for; undefined links the habit alone. */
  readonly promptMeasureId: string | undefined
}

export interface FollowUpPlan {
  readonly goalId: string
  readonly doneEvent: DoneEventPlan | null
  readonly habits: readonly HabitPlan[]
}

interface Created {
  readonly id: string
}

interface ActionOk {
  readonly data: unknown
}

interface ActionFailure {
  readonly error: unknown
}

type ActionResult = ActionOk | ActionFailure

interface CreateOutcome {
  /** The created row's id; null when none is known. */
  readonly id: string | null
  /** No answer came, so the row may be stored. */
  readonly unconfirmed: boolean
}

async function created(run: () => Promise<ActionResult>): Promise<CreateOutcome> {
  try {
    const result = await run()
    return { id: 'error' in result ? null : (result.data as Created).id, unconfirmed: false }
  } catch (error) {
    return { id: null, unconfirmed: noticeUnconfirmed(error) === UNCONFIRMED }
  }
}

async function succeeded(run: () => Promise<ActionResult>): Promise<boolean> {
  try {
    return !('error' in (await run()))
  } catch (error) {
    noticeActionError(error)
    return false
  }
}

interface FollowUpOutcome {
  /** What was not added, as a phrase for the person; null when nothing is known to be missing. */
  readonly missed: string | null
  /** What got no answer and may be saved, as a phrase for the person; else null. */
  readonly unconfirmed: string | null
}

/** A create that made no row: refused, or not answered. */
function notCreated(name: string, { unconfirmed }: CreateOutcome): FollowUpOutcome {
  return unconfirmed ? { missed: null, unconfirmed: name } : { missed: name, unconfirmed: null }
}

export interface DoneEventOutcome extends FollowUpOutcome {
  /** An event created but not linked: a retry links this one rather than creating another. */
  readonly unlinkedId: string | null
}

/** Creates the done event and links it to the goal. */
export async function addDoneEvent(goalId: string, plan: DoneEventPlan): Promise<DoneEventOutcome> {
  const name = `the event “${plan.title}”`
  const event = await created(() =>
    createEvent({
      title: plan.title,
      startAt: new Date(`${plan.date}${ALL_DAY_START}`).toISOString(),
      endAt: new Date(`${plan.date}${ALL_DAY_END}`).toISOString(),
      allDay: true,
      visibility: OWNER_ONLY_VISIBILITY,
    }),
  )
  const eventId = event.id
  if (eventId === null) return { ...notCreated(name, event), unlinkedId: null }
  const linked = await succeeded(() => setGoalDoneEvent({ goalId, eventId }))
  return linked
    ? { missed: null, unconfirmed: null, unlinkedId: null }
    : { missed: `${name}${NOT_LINKED}`, unconfirmed: null, unlinkedId: eventId }
}

async function addHabit(goalId: string, plan: HabitPlan): Promise<FollowUpOutcome> {
  const name = `the habit “${plan.habit.title}”`
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const visibility = needsGear(plan.habit) ? { visibility: OWNER_ONLY_VISIBILITY } : {}
  const series = await created(() =>
    createSeries({ ...habitSeriesInput(plan.habit), ...visibility, timeZone }),
  )
  const seriesId = series.id
  if (seriesId === null) return notCreated(name, series)
  const { promptMeasureId } = plan
  const linked = await succeeded(() =>
    linkSeries(
      promptMeasureId === undefined ? { goalId, seriesId } : { goalId, seriesId, promptMeasureId },
    ),
  )
  return { missed: linked ? null : `${name}${NOT_LINKED}`, unconfirmed: null }
}

export interface FollowUpResult {
  /** What was not added. */
  readonly missed: readonly string[]
  /** What got no answer and may be saved. */
  readonly unconfirmed: readonly string[]
}

function phrases(all: readonly (string | null)[]): string[] {
  return all.filter((phrase): phrase is string => phrase !== null)
}

/**
 * Runs the plan one write at a time and returns what was NOT added and what may
 * or may not have been, each as a phrase for the person ("the habit “Run”");
 * both empty when everything was added.
 */
export async function runFollowUps(plan: FollowUpPlan): Promise<FollowUpResult> {
  const outcomes: FollowUpOutcome[] = []
  if (plan.doneEvent !== null) {
    outcomes.push(await addDoneEvent(plan.goalId, plan.doneEvent))
  }
  for (const habit of plan.habits) outcomes.push(await addHabit(plan.goalId, habit))
  return {
    missed: phrases(outcomes.map((outcome) => outcome.missed)),
    unconfirmed: phrases(outcomes.map((outcome) => outcome.unconfirmed)),
  }
}

/** One toast line for a saved goal whose follow-ups did not all land. */
export function missedText(missed: readonly string[]): string {
  return `Your goal is saved, but these were not added: ${missed.join('; ')}.`
}

/** The line for follow-ups that got no answer, naming them beside the shared words. */
export function unconfirmedText(unconfirmed: readonly string[]): string {
  return `Your goal is saved. ${UNCONFIRMED_NOTICE} Not confirmed: ${unconfirmed.join('; ')}.`
}
