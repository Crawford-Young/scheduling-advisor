// What a person types to confirm deleting their account. Pure: the dialog and
// the server share it, and the server checks again against its own row.

const WORD_WITHOUT_USERNAME = 'delete'

/** Longer than any username, short enough to refuse a pasted page. */
export const CONFIRMATION_MAX_LENGTH = 100

/** The text to type: the username, or a word for a person who has none. */
export function confirmationWord(username: string | null): string {
  return username ?? WORD_WITHOUT_USERNAME
}

/** Spaces around it and capitals don't matter: a phone keyboard adds both. */
export function isDeletionConfirmed(username: string | null, typed: string): boolean {
  return typed.trim().toLowerCase() === confirmationWord(username).toLowerCase()
}
