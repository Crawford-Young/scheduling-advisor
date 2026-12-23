import { z } from 'zod'
import { DENY_SIGNAL, denyLine } from '@/lib/chat/card-signal'

// #883: the chat composer's text, kept across the way on an error row offers: a
// reload ("Reload to see the reply" after a 409 or a lost connection), or
// signing in again after a 401. The failed send handed its text back to the
// composer. One-shot, per conversation, in sessionStorage, so it stays in this
// tab. Client-only; read after mount.
const STORAGE_KEY_PREFIX = 'chat-composer-draft:'

// sessionStorage is untrusted input: only a text comes back. It may be longer
// than one message, as a refused text is put before a newer one (`joinTexts`).
const draftSchema = z.string().trim().min(1)

const TEXT_SEPARATOR = '\n'
// What sits between a declined card's summary and the typed reason, read off a
// line built without a summary.
const REASON_MARKER = denyLine('', '.').slice(DENY_SIGNAL.length, -1)

function storageKey(conversationId: string): string {
  return `${STORAGE_KEY_PREFIX}${conversationId}`
}

/**
 * Keep `text` for `conversationId` while the page is left and loaded again. An
 * empty composer keeps nothing; a storage that throws (switched off, full)
 * costs only the draft.
 */
export function saveComposerDraft(conversationId: string, text: string): void {
  if (text.trim() === '') return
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

/** Texts that belong in one composer, oldest first, each on its own line; blank ones are left out. */
export function joinTexts(texts: readonly string[]): string {
  return texts.filter((text) => text.trim() !== '').join(TEXT_SEPARATOR)
}

/**
 * The reason the person typed on a declined card, read off the line the card
 * sent; empty when it carries none. Split at the first marker, so a reason that
 * holds the marker's own words comes back whole.
 */
export function declineReason(line: string): string {
  const marker = line.indexOf(REASON_MARKER)
  if (!line.startsWith(DENY_SIGNAL) || marker === -1) return ''
  return line.slice(marker + REASON_MARKER.length)
}
