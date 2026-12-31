import type { HabitProposal } from '@/lib/chat/habit-proposal'
import {
  fixedWarning,
  fixedWarningOnce,
  overlapsFixed,
  type ProposalSlot,
} from '@/lib/chat/overlaps-fixed'
import type { DayRange } from '@/lib/chat/day-range'
import { proposalInstant } from '@/lib/chat/proposal-series'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import type { NewChatCard } from '@/server/api-v1/chat-cards'
import { readEventsInRange } from '@/server/queries/events-in-range'

// The website's cards to add warn of the fixed events they overlap. The app's
// cards carry the same words as a note, found with the same rule.

/** What `cardsFromTool` puts in the proposal of a card to add, as far as the warning needs it. */
type SlotsOf = Readonly<{ timeZone: string }> & ProposalSlot & Pick<HabitProposal, 'sessions'>

function dayRangeIn(date: string, timeZone: string): DayRange {
  return {
    dayStart: proposalInstant(date, '00:00', timeZone).toISOString(),
    dayEnd: proposalInstant(date, '24:00', timeZone).toISOString(),
  }
}

async function overlapWarning(userId: string, card: NewChatCard): Promise<string | null> {
  const proposal = card.proposal as unknown as SlotsOf
  const { timeZone } = proposal
  const habit = card.kind === 'habit'
  // As on the website: the first day of an event that repeats, the first week of a habit.
  const slots = habit ? proposal.sessions : [proposal]
  const days = slots.map(({ date }) => dayRangeIn(date, timeZone))
  // Sessions come in date order, seven days at most from first to last: one short read.
  const range = { dayStart: days[0]!.dayStart, dayEnd: days.at(-1)!.dayEnd }
  const events = await readEventsInRange(userId, range)
  const met = slots.flatMap((slot, index) =>
    overlapsFixed(slot, events, days[index]!, (date, time) =>
      proposalInstant(date, time, timeZone).getTime(),
    ),
  )
  return habit ? fixedWarningOnce(met) : fixedWarning(met)
}

/**
 * `card`, just made by `cardsFromTool` in a turn of `userId`, with the warning
 * among its notes when it would add something over a fixed event. One read for
 * a card to add, none for any other. A failed read warns of nothing, as on the
 * website: it never holds a card back.
 */
export async function withOverlapNote<Card extends NewChatCard>(
  userId: string,
  card: Card,
): Promise<Card> {
  if (card.kind !== 'add_event' && card.kind !== 'habit') return card
  try {
    const warning = await overlapWarning(userId, card)
    return warning === null ? card : { ...card, notes: [...card.notes, warning] }
  } catch (error) {
    logger.error(
      { userId, errorName: errorName(unwrapQueryError(error)) },
      'withOverlapNote failed',
    )
    return card
  }
}
