/**
 * Whether the chat popup's panel is open, published by `ChatPopup` and read
 * with `useSyncExternalStore`, so a modal elsewhere in the `(app)` layout (the
 * sharing setup step) waits instead of covering the non-modal chat.
 */
let open = false
const listeners = new Set<() => void>()

export function isChatOpen(): boolean {
  return open
}

/** The server never has an open chat. */
export function isChatOpenOnServer(): boolean {
  return false
}

export function setChatOpen(next: boolean): void {
  if (next === open) return
  open = next
  for (const listener of listeners) listener()
}

export function subscribeToChatOpen(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
