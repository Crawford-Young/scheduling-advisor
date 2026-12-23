// The browser's Back closes an open panel instead of leaving the page (#799).
//
// While any panel is open the page holds ONE extra history entry for the same
// URL, the guard, shared by every open panel. Back then lands on the page's own
// entry, and the panel opened last is asked. A panel that stays open gets a new
// guard; once none is open the guard is taken away again, so no dead entry is
// left to press Back through.
//
// The steps on and off the guard are nobody else's business: not the router's,
// whose restore can drop a pending refresh, nor the Events page's own listeners'.
// The event is stopped here, which only works on listeners added LATER: browsers
// run `popstate` listeners on window in the order they were added, capture or
// not. So `src/instrumentation-client.ts` starts this before the router loads.
//
// Use it through `use-back-closes.ts`.

/** In `history.state`: this entry is a guard. It survives a reload. */
const GUARD_MARKER = 'backGuard'

interface Layer {
  readonly onBack: () => void
}

interface EntryContent {
  readonly state: object
  readonly href: string
}

interface Guard {
  /** The URL of the page's own entry, right below. */
  readonly below: string
  /** What the router wrote on the guard since; it belongs to the entry below. */
  readonly written: EntryContent | null
  /** The guard is being taken away: `history.back()` has not landed yet. */
  readonly leaving: boolean
  /** A step off it has begun: what is written now is on another entry. */
  readonly left: boolean
}

interface EntryChangeEvent extends Event {
  readonly navigationType?: string | null
}

const layers: Layer[] = []
let guard: Guard | null = null
let pending: ReturnType<typeof setTimeout> | undefined
let listening = false

function currentState(): object {
  return (window.history.state as object | null) ?? {}
}

function onGuardEntry(): boolean {
  return GUARD_MARKER in currentState()
}

function withoutMarker(state: object): object {
  return Object.fromEntries(Object.entries(state).filter(([key]) => key !== GUARD_MARKER))
}

/** Puts the history in line with what is open. */
function reconcile(): void {
  pending = undefined
  // Its landing reconciles again.
  if (guard?.leaving) return
  const onGuard = onGuardEntry()
  const below = guard?.below ?? window.location.href
  if (layers.length > 0) {
    if (guard !== null) return
    // The router's state goes along, so it reads the guard as its own entry. A
    // guard left by a reload is used again. The push is reported as any other
    // (`onEntryChange`), so the guard is noted after it.
    if (!onGuard) window.history.pushState({ ...currentState(), [GUARD_MARKER]: true }, '')
    guard = { below, written: null, leaving: false, left: false }
    return
  }
  // Off the guard with nothing open: a navigation left it, which stands.
  guard = onGuard ? { below, written: guard?.written ?? null, leaving: true, left: false } : null
  if (onGuard) window.history.back()
}

/** After a tick: one panel closing as the next opens (or StrictMode) is no change. */
function scheduleReconcile(): void {
  pending ??= setTimeout(reconcile)
}

function onPopState(event: PopStateEvent): void {
  if (onGuardEntry()) {
    // Reached again: by Forward, or by Back from a page opened over it. An open
    // panel takes it over; else one step more, which the router hears, since it
    // may still show that other page.
    event.stopImmediatePropagation()
    guard = null
    if (layers.length > 0) scheduleReconcile()
    else window.history.back()
    return
  }
  const left = guard
  guard = null
  // Somewhere else than right below (several steps at once) is a real leave.
  if (left === null || window.location.href !== left.below) return
  event.stopImmediatePropagation()
  if (left.written !== null) {
    window.history.replaceState(left.written.state, '', left.written.href)
  }
  if (!left.leaving) layers.at(-1)?.onBack()
  scheduleReconcile()
}

/**
 * The router rewrites the current entry when a refresh or a `router.replace`
 * lands, and its state drops the marker. Only the Navigation API reports that;
 * a browser without it keeps one dead entry in that case.
 */
function onEntryChange({ navigationType }: EntryChangeEvent): void {
  // A new page opened over the guard: that navigation stands.
  if (navigationType === 'push') guard = null
  if (guard === null) return
  if (navigationType === 'traverse') guard = { ...guard, left: true }
  if (guard.left || navigationType !== 'replace') return
  const state = currentState()
  guard = {
    ...guard,
    written: { state: withoutMarker(state), href: window.location.href },
  }
  if (!onGuardEntry()) window.history.replaceState({ ...state, [GUARD_MARKER]: true }, '')
}

/** Once per page load, and for good: a guard can still be reached after its panel is gone. */
export function startBackGuard(): void {
  if (listening) return
  listening = true
  window.addEventListener('popstate', onPopState)
  const { navigation } = window as { readonly navigation?: EventTarget }
  navigation?.addEventListener('currententrychange', onEntryChange)
}

/** Takes away a guard that a reload left behind, unless a panel opens now. */
export function sweepBackGuard(): void {
  startBackGuard()
  scheduleReconcile()
}

/** A panel opened: Back calls `onBack` until the returned function is called. */
export function openBackLayer(onBack: () => void): () => void {
  const layer: Layer = { onBack }
  layers.push(layer)
  sweepBackGuard()
  return () => {
    layers.splice(layers.indexOf(layer), 1)
    scheduleReconcile()
  }
}
