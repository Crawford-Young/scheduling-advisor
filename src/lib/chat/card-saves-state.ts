// Where each card's save stands, by the card. A card drawn again (its chat was
// left and opened) reads it: a save still out, one that failed or was refused
// for good, one that landed. This tab's memory only, like the cards themselves.

export interface CardFailure {
  readonly text: string
  /**
   * Set when trying again can't help. A check-in's session is `gone` or has
   * `changed`; `invalid` is a proposal the action will never accept.
   */
  readonly refused?: 'gone' | 'changed' | 'invalid'
  /** A drawing of the card has shown it. */
  readonly seen?: boolean
}

export interface CardSaveState {
  readonly saving?: boolean
  readonly saved?: boolean
  /** What the landed write answered, for a drawing that didn't make it. */
  readonly data?: unknown
  /** A press had no answer, so what it sent may be stored. */
  readonly unanswered?: boolean
  readonly failure?: CardFailure | undefined
}

export const UNSAVED: CardSaveState = Object.freeze({})

const states = new Map<string, CardSaveState>()
const listeners = new Set<() => void>()

export function cardSaveState(key: string): CardSaveState {
  return states.get(key) ?? UNSAVED
}

export function updateCardSaveState(key: string, change: CardSaveState): void {
  states.set(key, { ...cardSaveState(key), ...change })
  listeners.forEach((listener) => listener())
}

/**
 * A card being drawn anew starts over from a failure that was already read and
 * that another press can change. One that landed unread, or is for good, stays.
 */
export function dropReadFailure(key: string): void {
  const { failure } = cardSaveState(key)
  if (failure?.seen && failure.refused === undefined) {
    states.set(key, { ...cardSaveState(key), failure: undefined })
  }
}

/** Lets a finished save go, for a card whose Saved state is not kept from here. */
export function dropSaved(key: string): void {
  const { saved, saving, ...rest } = cardSaveState(key)
  if (saved && !saving) states.set(key, rest)
}

export function subscribeToCardSaveStates(listener: () => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export function forgetCardSaveStates(): void {
  states.clear()
}
