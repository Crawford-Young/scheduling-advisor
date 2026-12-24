import { z } from 'zod'
import type { ChatAppendMessage } from '@/components/chat/event-proposal-card'

// #883: the chat composer's text, kept while its chat is left: the popup closed
// or expanded, another page opened, a reload the error row offers, or signing in
// again after a 401. One-shot, per conversation, in sessionStorage, so it stays in this
// tab. Client-only; read after mount.
export const COMPOSER_DRAFT_KEY_PREFIX = 'chat-composer-draft:'

// sessionStorage is untrusted input: only a text comes back. It may be longer
// than one message, as a refused text is put before a newer one (`joinTexts`).
const draftSchema = z.string().trim().min(1)

const TEXT_SEPARATOR = '\n'

function storageKey(conversationId: string): string {
  return `${COMPOSER_DRAFT_KEY_PREFIX}${conversationId}`
}

/**
 * Keep `text` for `conversationId` while the chat is left. An empty composer
 * drops an older draft; a storage that throws (switched off, full) costs only
 * the draft.
 */
export function saveComposerDraft(conversationId: string, text: string): void {
  if (text.trim() === '') return clearComposerDraft(conversationId)
  try {
    window.sessionStorage.setItem(storageKey(conversationId), text)
  } catch {
    // The page is left without the draft.
  }
}

/** Remove the draft kept for a conversation: it was deleted, or its page never went away. */
export function clearComposerDraft(conversationId: string): void {
  try {
    window.sessionStorage.removeItem(storageKey(conversationId))
  } catch {
    // Nothing to clear if storage is unavailable.
  }
}

/** The text kept for `conversationId`, removed as it is read; null when none is. */
export function takeComposerDraft(conversationId: string): string | null {
  try {
    const key = storageKey(conversationId)
    const raw = window.sessionStorage.getItem(key)
    window.sessionStorage.removeItem(key)
    const parsed = draftSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

const returnListeners = new Set<() => void>()

/** Hand back a text whose send failed after its chat was left: before any draft kept there since. */
export function returnToDraft(conversationId: string, text: string): void {
  saveComposerDraft(conversationId, joinTexts([text, takeComposerDraft(conversationId)]))
  returnListeners.forEach((listener) => listener())
}

/** Calls `listener` after each text handed back, until the returned function is called. */
export function subscribeToReturnedDrafts(listener: () => void): () => void {
  returnListeners.add(listener)
  return () => void returnListeners.delete(listener)
}

/** Texts that belong in one composer, oldest first, each on its own line; blank ones are left out. */
export function joinTexts(texts: readonly (string | null)[]): string {
  return texts.filter((text) => text !== null && text.trim() !== '').join(TEXT_SEPARATOR)
}

/**
 * The reason the person typed on the declined card that sent `line`; null when
 * they typed none. Never read off the line: a title can hold the same words.
 */
export function declineReason(line: Pick<ChatAppendMessage, 'content' | 'reason'>): string | null {
  return line.reason?.trim() ? line.reason : null
}
