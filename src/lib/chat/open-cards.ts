// The event, habit and check-in cards of each conversation, open or decided. The
// stored history is text-only, so a chat that is left and opened again draws them
// from here, on the popup and on /chat alike. Only this tab's memory: a reload
// ends it, and another tab has its own.
import { forgetCardSaveStates } from '@/lib/chat/card-saves-state'
import type { CardOutcome, CarriedProposal } from '@/lib/chat/pending-proposals'

const cardsByConversation = new Map<string, readonly CarriedProposal[]>()

/** The conversation's cards, oldest first. */
export function openCards(conversationId: string | null): readonly CarriedProposal[] {
  return (conversationId !== null && cardsByConversation.get(conversationId)) || []
}

/** Keep a card as it is drawn. One kept already stays as it is: it was drawn again. */
export function keepOpenCard(conversationId: string, card: CarriedProposal): void {
  const cards = openCards(conversationId)
  if (cards.some(({ toolCallId }) => toolCallId === card.toolCallId)) return
  cardsByConversation.set(conversationId, [...cards, card])
}

/** Forget a card: its reply failed. */
export function closeCard(conversationId: string, toolCallId: string): void {
  const left = openCards(conversationId).filter((card) => card.toolCallId !== toolCallId)
  cardsByConversation.set(conversationId, left)
}

/** Keep a card as confirmed or declined. It no longer hangs on its reply. */
export function decideCard(conversationId: string, toolCallId: string, outcome: CardOutcome): void {
  const cards = openCards(conversationId).map((card) =>
    card.toolCallId === toolCallId ? { ...card, outcome, unfinished: false } : card,
  )
  cardsByConversation.set(conversationId, cards)
}

/** Forget every conversation's cards: the person signed out. */
export function forgetOpenCards(): void {
  cardsByConversation.clear()
  forgetCardSaveStates()
}

interface HistoryRow {
  readonly id: string
  readonly role: string
}

/**
 * Settle the cards of unfinished replies by `rows`, a history whose last turn is
 * over. A reply directly after the card's own question is the one that drew it:
 * the card is kept. Anything else there means that reply failed: the card goes, as
 * a Retry draws it again. A question the history does not hold settles nothing.
 */
export function settleOpenCards(conversationId: string, rows: readonly HistoryRow[]): void {
  const settled = openCards(conversationId).flatMap((card) => {
    const asked = rows.findIndex(({ id }) => id === card.questionId)
    if (!card.unfinished || asked === -1) return [card]
    return rows[asked + 1]?.role === 'assistant' ? [{ ...card, unfinished: false }] : []
  })
  cardsByConversation.set(conversationId, settled)
}
