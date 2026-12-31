import { z } from 'zod'
import {
  actionCardSummary,
  eventCardSummary,
  habitCardSummary,
  measureCardSummary,
  proposedLine,
} from '@/lib/chat/card-signal'
import { changeProposalSummaries } from '@/lib/chat/change-proposal'
import {
  CHECK_IN_PROPOSAL_TOOL_NAME,
  checkInCardDetail,
  checkInCardSummary,
  parseCheckInProposal,
} from '@/lib/chat/check-in-proposal'
import { parseHabitProposal } from '@/lib/chat/habit-proposal'
import { parseMeasureProposal } from '@/lib/chat/measure-proposal'
import {
  parsePlanChangeProposal,
  PLAN_CHANGE_TOOL_NAME,
  planChangeCardDetail,
  planChangeCardSummary,
  type PlanChangeProposal,
} from '@/lib/chat/plan-change'
import {
  parseSeriesChangeProposal,
  SERIES_CHANGE_TOOL_NAME,
  seriesChangeSummary,
} from '@/lib/chat/series-change'

// The `Proposed:` lines a card stands for, built from its tool output. Pure and
// client-safe: the server stores them, and the chat reads them back.

/** The fields of a `proposeEvent` output its card names. */
const eventProposalSchema = z.object({
  title: z.string(),
  date: z.string(),
  start: z.string(),
  end: z.string(),
  recurrence: z.string().optional(),
})

/** The fields of a `proposeAction` output (an update or delete) its card names. */
const actionProposalSchema = z.object({
  action: z.string(),
  date: z.string().optional(),
  time: z.string().optional(),
  detail: z.string().optional(),
})

/** What the cards for one tool output propose; none when it is no proposal this reads. */
function proposalSummaries(toolName: string, output: unknown): string[] {
  if (toolName === 'proposeChanges') return changeProposalSummaries(output)
  if (toolName === SERIES_CHANGE_TOOL_NAME) {
    return (parseSeriesChangeProposal(output)?.cards ?? []).map(seriesChangeSummary)
  }
  if (toolName === 'proposeEvent') {
    const event = eventProposalSchema.safeParse(output)
    return event.success
      ? [eventCardSummary({ ...event.data, recurring: Boolean(event.data.recurrence) })]
      : []
  }
  if (toolName === 'proposeAction') {
    const action = actionProposalSchema.safeParse(output)
    return action.success ? [actionCardSummary(action.data)] : []
  }
  if (toolName === 'proposeHabit') {
    const habit = parseHabitProposal(output)
    return habit === null ? [] : [habitCardSummary(habit)]
  }
  const measure = parseMeasureProposal(output)
  return measure === null ? [] : [measureCardSummary(measure, false)]
}

/** A plan card as the reply that drew it stores it: what it proposes, then every before and after. */
export function planChangeProposedLine(change: PlanChangeProposal): string {
  return proposedLine(planChangeCardSummary(change, false), planChangeCardDetail(change))
}

/** The `Proposed:` lines for one tool output; a walk card's also holds all it shows. */
export function proposalLines(toolName: string, output: unknown): string[] {
  if (toolName === CHECK_IN_PROPOSAL_TOOL_NAME) {
    const checkIn = parseCheckInProposal(output)
    return checkIn === null
      ? []
      : [proposedLine(checkInCardSummary(checkIn, false), checkInCardDetail(checkIn))]
  }
  if (toolName === PLAN_CHANGE_TOOL_NAME) {
    const change = parsePlanChangeProposal(output)
    return change === null ? [] : [planChangeProposedLine(change)]
  }
  return proposalSummaries(toolName, output).map((summary) => proposedLine(summary))
}
