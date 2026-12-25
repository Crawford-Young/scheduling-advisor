// Card saves whose server action has not answered yet, by conversation. A turn
// that answers a question again reads what was saved before it draws a card, so
// it waits for them: sent sooner, it would offer the same change twice. Kept
// here, not in a chat surface, so leaving a chat and coming back still finds
// them. A reload ends the page's memory, and this record with it.
import { reportError } from '@/lib/report-error'

/** Null: a chat not created yet, which has no cards. */
type ConversationId = string | null

const openSaves = new Map<Promise<void>, ConversationId>()
const listeners = new Set<() => void>()

function announce(): void {
  listeners.forEach((listener) => listener())
}

function savesOf(conversationId: ConversationId): readonly Promise<void>[] {
  return [...openSaves].filter(([, id]) => id === conversationId).map(([save]) => save)
}

/** Record `save` until it answers. A card handles its own failures, so one that rejects is reported. */
export function trackOpenSave(conversationId: ConversationId, save: Promise<void>): void {
  openSaves.set(save, conversationId)
  announce()
  void save.catch(reportError).finally(() => {
    openSaves.delete(save)
    announce()
  })
}

export function openSaveCount(conversationId: ConversationId): number {
  return savesOf(conversationId).length
}

/** Calls `listener` as any save starts or answers, until the returned function is called. */
export function subscribeToOpenSaves(listener: () => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Resolves once the conversation has no open save, one started meanwhile included. */
export async function openSavesSettled(conversationId: ConversationId): Promise<void> {
  while (openSaveCount(conversationId) > 0) await Promise.allSettled(savesOf(conversationId))
}
