import { COMPOSER_DRAFT_KEY_PREFIX } from './composer-draft'
import {
  PENDING_HABITS_KEY_PREFIX,
  PENDING_PROPOSALS_KEY_PREFIX,
  forgetTakenProposals,
} from './pending-proposals'

/** What a chat keeps in the tab's `sessionStorage`, one key per conversation. */
export const KEPT_CHAT_PREFIXES: readonly string[] = [
  PENDING_PROPOSALS_KEY_PREFIX,
  PENDING_HABITS_KEY_PREFIX,
  COMPOSER_DRAFT_KEY_PREFIX,
]

/**
 * Takes every conversation's undecided cards and unsent text out of this tab,
 * so the next person to sign in here does not find them. Client-only.
 */
export function clearKeptChat(): void {
  forgetTakenProposals()
  try {
    const storage = window.sessionStorage
    // Listed first: removing a key while walking the storage would skip one.
    Object.keys(storage)
      .filter((key) => KEPT_CHAT_PREFIXES.some((prefix) => key.startsWith(prefix)))
      .forEach((key) => storage.removeItem(key))
  } catch {
    // Storage blocked: nothing was kept, and signing out goes ahead.
  }
}
